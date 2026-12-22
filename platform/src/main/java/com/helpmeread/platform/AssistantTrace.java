package com.helpmeread.platform;

import jakarta.servlet.http.HttpServletResponse;
import java.nio.file.*;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.function.Supplier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.ObjectMapper;

/** Private metadata log. Do not pass text, account identifiers, request bodies or exception messages. */
@Component
final class AssistantTrace {
    private final ObjectMapper json;
    private final String directory;
    private final boolean enabled;
    private boolean warned;

    AssistantTrace(ObjectMapper json, @Value("${READER_AI_TRACE_DIR:../.platform/ai-traces}") String directory,
                   @Value("${READER_AI_TRACE:true}") boolean enabled) {
        this.json = json;
        this.directory = directory;
        this.enabled = enabled;
    }

    Request start(HttpServletResponse response, String operation) {
        var request = new Request();
        if (enabled) {
            response.setHeader("X-Trace-Id", request.id);
            request.event("start", Map.of("operation", operation));
        }
        return request;
    }

    final class Request {
        final String id = enabled ? UUID.randomUUID().toString().replace("-", "") : null;
        private final long start = System.nanoTime();
        private String stage = "prepare";

        void event(String name, Map<String, ?> fields) {
            if (!enabled) return;
            stage = name;
            var now = Instant.now();
            var row = new LinkedHashMap<String,Object>();
            row.put("ts", now.toString());
            row.put("component", "platform");
            row.put("trace_id", id);
            row.put("elapsed_ms", (System.nanoTime()-start)/1_000_000);
            row.put("event", name);
            row.putAll(fields);
            append(now, row);
        }

        <T> T run(Supplier<T> action) {
            try {
                T result = action.get();
                event("end", Map.of("status", "ok"));
                return result;
            } catch (RuntimeException e) {
                var fields = new HashMap<String,Object>();
                fields.put("status", "error");
                fields.put("stage", stage);
                fields.put("error", e.getClass().getSimpleName());
                if (e instanceof ResponseStatusException r) fields.put("http_status", r.getStatusCode().value());
                event("end", fields);
                throw e;
            }
        }
    }

    // One writer in the local platform process. Only rotate files created for this component.
    private synchronized void append(Instant now, Map<String,Object> row) {
        try {
            Path dir = Path.of(directory);
            var day = now.atZone(ZoneOffset.UTC).toLocalDate();
            var format = DateTimeFormatter.BASIC_ISO_DATE;
            Files.createDirectories(dir, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
            String stem = "platform-" + day.format(format);
            Path path = dir.resolve(stem + ".jsonl");
            String line = json.writeValueAsString(row) + "\n";
            if (Files.exists(path) && Files.size(path) + line.length() > 10 * 1024 * 1024) {
                Files.move(path, dir.resolve(stem + "-" + now.toEpochMilli() + ".jsonl"));
            }
            if (!Files.exists(path)) {
                String cutoff = "platform-" + day.minusDays(13).format(format);
                try (var paths = Files.list(dir)) {
                    var old = paths.filter(p -> p.getFileName().toString().matches("platform-[0-9]{8}(-[0-9]{13})?\\.jsonl"))
                            .sorted(Comparator.reverseOrder()).toList();
                    for (int i=0; i<old.size(); i++)
                        if (i>=13 || old.get(i).getFileName().toString().compareTo(cutoff)<0) Files.deleteIfExists(old.get(i));
                }
                Files.createFile(path, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
            }
            Files.writeString(path, line, StandardOpenOption.APPEND, LinkOption.NOFOLLOW_LINKS);
        } catch (Exception ignored) {
            if (!warned) {
                warned = true;
                org.slf4j.LoggerFactory.getLogger(AssistantTrace.class).warn("Assistant trace unavailable. Check log directory and permissions.");
            }
        }
    }
}
