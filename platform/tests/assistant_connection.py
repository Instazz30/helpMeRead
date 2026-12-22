"""Exercise DeepSeek transport without real credentials or billable calls."""
from io import BytesIO
import socket
import ssl
from unittest import TestCase
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError, URLError

from explanation import ModelError, request_explanation


@patch.dict("os.environ", AGENT_ENGINE="legacy")
class ConnectionTests(TestCase):
    @patch("explanation.build_opener")
    def test_new_question_resolves_current_proxy_without_retrying_first(self, build):
        stale, current = MagicMock(), MagicMock()
        stale.open.side_effect = URLError(ConnectionRefusedError())
        current.open.return_value.__enter__.return_value.read.return_value = (
            b'{"choices":[{"message":{"content":"ok"}}]}'
        )
        build.side_effect = [stale, current]
        with self.assertRaisesRegex(ModelError, "代理"):
            request_explanation([], "test")
        stale.open.assert_called_once()
        self.assertEqual(request_explanation([], "test"), "ok")
        current.open.assert_called_once()

    @patch("explanation.build_opener")
    def test_network_and_provider_errors_are_distinct(self, build):
        for error, expected in [
            (URLError(socket.gaierror()), "DNS"),
            (URLError(ssl.SSLCertVerificationError()), "证书"),
            (URLError(TimeoutError()), "超时"),
            (HTTPError("https://api.deepseek.com", 401, "Unauthorized", {}, BytesIO()), "密钥"),
            (HTTPError("https://api.deepseek.com", 429, "Rate limited", {}, BytesIO()), "限流"),
        ]:
            with self.subTest(expected=expected):
                if isinstance(error, HTTPError):
                    self.addCleanup(error.close)
                build.return_value.open.side_effect = error
                with self.assertRaisesRegex(ModelError, expected):
                    request_explanation([], "test")

