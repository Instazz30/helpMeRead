package com.helpmeread.platform;

import jakarta.servlet.http.HttpServletRequest;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;

/** Only verifies Agent-to-Java callbacks. User and document authorization stays in ReaderContextService. */
@Component
final class InternalAccess {
    private final byte[] current;
    private final byte[] previous;
    private final long until;

    InternalAccess(Environment env) {
        String fallback = "production".equals(env.getProperty("READER_MODE")) ? "" : env.getProperty("reader.agent-token","");
        current = bearer(env.getProperty("READER_CALLBACK_TOKEN",fallback));
        previous = bearer(env.getProperty("READER_CALLBACK_TOKEN_PREVIOUS",""));
        until = Long.parseLong(env.getProperty("READER_CALLBACK_TOKEN_PREVIOUS_UNTIL","0"));
    }

    private static byte[] bearer(String value) {
        return value.length()<32 ? null : ("Bearer "+value).getBytes(StandardCharsets.UTF_8);
    }

    boolean allows(HttpServletRequest request) {
        if (!Boolean.TRUE.equals(request.getAttribute(RequestBoundary.DIRECT_TOOL)) || current==null) return false;
        var values = request.getHeaders("Authorization");
        if (!values.hasMoreElements()) return false;
        byte[] supplied = values.nextElement().getBytes(StandardCharsets.UTF_8);
        if (values.hasMoreElements()) return false;
        return MessageDigest.isEqual(current,supplied) || (previous!=null && Instant.now().getEpochSecond()<until
                && MessageDigest.isEqual(previous,supplied));
    }
}
