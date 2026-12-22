package com.helpmeread.platform;

import java.net.URI;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;
import java.util.function.BiConsumer;
import org.springframework.core.env.Environment;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

@Component
public class AgentClient {
    private final ObjectMapper json;
    private final String token;
    private final URI endpoint;
    private final URI parseEndpoint;
    private final HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1)
            .proxy(HttpClient.Builder.NO_PROXY).followRedirects(HttpClient.Redirect.NEVER)
            .connectTimeout(Duration.ofSeconds(5)).build();

    public AgentClient(ObjectMapper json, Environment env) {
        this.json = json;
        this.token = env.getProperty("reader.agent-token","");
        String url = env.getRequiredProperty("reader.agent-url");
        this.endpoint = URI.create(url + "/answer");
        this.parseEndpoint = URI.create(url + "/parse");
    }

    public Map<String, Object> parse(DocumentVersions.Version version, java.nio.file.Path file) {
        if (token.length() < 32) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "请配置服务端解析连接。");
        try {
            var request = HttpRequest.newBuilder(parseEndpoint).timeout(Duration.ofSeconds(120))
                    .header("Authorization", "Bearer " + token).header("Content-Type", "application/octet-stream")
                    .header("X-Document-Format", version.format()).header("X-Content-Sha256", version.sha256())
                    .POST(HttpRequest.BodyPublishers.ofFile(file)).build();
            var response = client.send(request, HttpResponse.BodyHandlers.ofString());
            Map<String, Object> result = json.readValue(response.body(), new TypeReference<>() {});
            if (response.statusCode() != 200) {
                boolean fileError = response.statusCode() == 400 || response.statusCode() == 413 || response.statusCode() == 422;
                throw new ResponseStatusException(fileError ? HttpStatus.UNPROCESSABLE_ENTITY : HttpStatus.BAD_GATEWAY,
                        fileError && result.get("detail") instanceof String detail ? detail : "解析服务暂时不可用，稍后将重试。");
            }
            return result;
        } catch (ResponseStatusException error) {
            throw error;
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "解析任务中断，稍后将重试。");
        } catch (Exception error) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "暂时无法连接解析服务，稍后将重试。");
        }
    }

    public Map<String, Object> answer(Map<String, Object> body, String traceId) {
        return post(endpoint, body, 240, traceId);
    }

    public String title(java.util.List<ReaderConversationService.Turn> turns, String traceId) {
        var title = post(endpoint.resolve("title"), turns, 18, traceId).get("title");
        return title instanceof String value && value.length() <= 80 ? value.strip() : "";
    }

    private Map<String, Object> post(URI target, Object body, int timeout, String traceId) {
        if (token.length() < 32) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "请配置服务端 Agent 连接。");
        try {
            var builder = HttpRequest.newBuilder(target).timeout(Duration.ofSeconds(timeout));
            if (traceId != null) builder.header("X-Trace-Id", traceId);
            var request = builder
                    .header("Authorization", "Bearer " + token).header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body))).build();
            var response = client.send(request, HttpResponse.BodyHandlers.ofString());
            Map<String, Object> result = json.readValue(response.body(), new TypeReference<>() {});
            if (response.statusCode() != 200) {
                throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,
                        result.get("detail") instanceof String detail ? detail : "Agent 暂时无法回答，请重试。");
            }
            return result;
        } catch (ResponseStatusException error) {
            throw error;
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "问答请求已中断。");
        } catch (Exception error) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "暂时无法连接阅读助手，请稍后重试。");
        }
    }

    public Map<String, Object> streamAnswer(Map<String, Object> body, BiConsumer<String, Object> events, String traceId) {
        if (token.length() < 32) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "请配置服务端 Agent 连接。");
        try {
            var builder = HttpRequest.newBuilder(URI.create(endpoint + "/stream")).timeout(Duration.ofSeconds(30));
            if (traceId != null) builder.header("X-Trace-Id", traceId);
            var request = builder
                    .header("Authorization", "Bearer " + token).header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body))).build();
            var response = client.send(request, HttpResponse.BodyHandlers.ofInputStream());
            try (var stream = new BufferedReader(new InputStreamReader(response.body(), StandardCharsets.UTF_8))) {
                if (response.statusCode() != 200) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "阅读助手暂时不可用。");
                String event = "";
                for (String line; (line = stream.readLine()) != null;) {
                    if (Thread.currentThread().isInterrupted()) throw new InterruptedException();
                    if (line.startsWith(":")) events.accept("ping", Map.of());
                    if (line.startsWith("event: ")) event = line.substring(7);
                    if (!line.startsWith("data: ")) continue;
                    Map<String, Object> data = json.readValue(line.substring(6), new TypeReference<>() {});
                    switch (event) {
                        case "result" -> { return data; }
                        case "error" -> throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,
                                data.get("message") instanceof String message ? message : "阅读助手暂时无法回答。");
                        case "progress", "preview" -> events.accept(event, data);
                        default -> { }
                    }
                }
            }
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "回答连接提前结束，请重试。");
        } catch (ResponseStatusException | java.io.UncheckedIOException error) {
            throw error;
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "问答请求已中断。");
        } catch (Exception error) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "暂时无法连接阅读助手，请稍后重试。");
        }
    }
}
