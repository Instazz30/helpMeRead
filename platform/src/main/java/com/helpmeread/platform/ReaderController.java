package com.helpmeread.platform;

import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.Principal;
import jakarta.servlet.http.HttpServletRequest;
import java.util.Map;
import org.springframework.core.io.FileSystemResource;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import org.springframework.web.server.ResponseStatusException;
import jakarta.validation.constraints.*;
import org.springframework.validation.annotation.Validated;

@RestController
@Validated
@RequestMapping("/api/v1/documents/{document}/reader")
public class ReaderController {
    private static final Map<String, String> MIME = Map.of("pdf", "application/pdf", "md", "text/markdown",
            "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    private final ReaderService reader;
    private final FileStorage storage;
    private final java.util.concurrent.Semaphore streamSlots = new java.util.concurrent.Semaphore(24);

    private final AssistantTrace traces;
    private final SessionAccess access;

    public ReaderController(ReaderService reader, FileStorage storage, AssistantTrace traces, SessionAccess access) {
        this.access = access;
        this.traces = traces;
        this.reader = reader;
        this.storage = storage;
    }

    @GetMapping("/file")
    ResponseEntity<?> file(Principal user, @PathVariable String document,
                           @RequestParam(required=false) Long version, @RequestParam(required=false) String sha256) throws IOException {
        var file = reader.file(user.getName(), document, version, sha256);
        var path = storage.path(file.objectKey());
        if (!Files.isRegularFile(path)) throw LibraryService.missing();
        return ResponseEntity.ok().header("Content-Type", MIME.get(file.format()))
                .header("Content-Disposition", org.springframework.http.ContentDisposition.attachment()
                        .filename(file.name(), StandardCharsets.UTF_8).build().toString())
                .header("X-File-Name", URLEncoder.encode(file.name(), StandardCharsets.UTF_8).replace("+", "%20"))
                .header("X-Reader-Version", Long.toString(file.id()))
                .header("Cache-Control", "private, no-store").contentLength(Files.size(path)).body(new FileSystemResource(path));
    }

    @GetMapping("/snapshot")
    ResponseEntity<?> snapshot(Principal user, @PathVariable String document,
                               @RequestParam(required=false) Long version, @RequestParam(required=false) Long parse) {
        var result = reader.documentSnapshot(user.getName(), document, version, parse);
        String state = (String) result.get("state");
        return ResponseEntity.status(state.equals("ready") ? 200 : state.equals("failed") ? 422 : 202)
                .header("Cache-Control", "private, no-store").body(result);
    }

    @PostMapping("/parse-retry")
    Object retry(HttpServletRequest request, @PathVariable String document, @RequestParam long version) {
        return reader.retryParse(SessionAccess.ticket(request), document, version);
    }

    @PostMapping("/save")
    Object save(HttpServletRequest request, @PathVariable String document, @RequestParam long baseVersion,
                @RequestParam MultipartFile file) throws IOException {
        return reader.saveMarkdown(SessionAccess.ticket(request), document, baseVersion, file);
    }

    @PostMapping("/highlights")
    Object highlights(HttpServletRequest request, @PathVariable String document, @RequestBody ReaderService.HighlightEdit input) {
        return reader.saveHighlights(SessionAccess.ticket(request), document, input);
    }

    @PostMapping("/citations")
    Object selection(HttpServletRequest request, @PathVariable String document, @RequestBody ReaderService.Question input) {
        return reader.saveSelection(SessionAccess.ticket(request), document, input);
    }

    @PostMapping("/explain")
    Object explain(HttpServletResponse response, HttpServletRequest request, @PathVariable String document, @RequestBody ReaderService.Question input) {
        var trace = traces.start(response, "explain");
        return trace.run(() -> reader.ask(SessionAccess.ticket(request), document, input, true, null, trace,request.getHeader("Idempotency-Key")));
    }

    @PostMapping("/threads")
    Object createThread(HttpServletRequest request, @PathVariable String document, @RequestBody ReaderConversationService.Create input) {
        return reader.createThread(SessionAccess.ticket(request), document, input);
    }

    @PostMapping("/threads/{thread}/title")
    Object threadTopic(HttpServletResponse response, HttpServletRequest request, @PathVariable String document, @PathVariable @Min(0) long thread,
                       @RequestParam long parse) {
        var trace = traces.start(response, "title");
        return trace.run(() -> Map.of("title", reader.threadTopic(SessionAccess.ticket(request), document, parse, thread, trace,request.getHeader("Idempotency-Key"))));
    }

    @PutMapping("/threads/{thread}")
    Object renameThread(HttpServletRequest request, @PathVariable String document, @PathVariable @Min(0) long thread,
                        @RequestBody ReaderConversationService.Rename input) {
        return Map.of("title", reader.renameThread(SessionAccess.ticket(request), document, thread, input));
    }

    @DeleteMapping("/threads/{thread}")
    Object deleteThread(HttpServletRequest request, @PathVariable String document, @PathVariable @Min(0) long thread,
                        @RequestParam long parse, @RequestParam @Min(0) long lastAnswer) {
        reader.deleteThread(SessionAccess.ticket(request), document, parse, thread, lastAnswer);
        return Map.of("ok", true);
    }

    @PutMapping("/learning")
    Object saveLearning(HttpServletRequest request, @PathVariable String document, @RequestBody ReaderConversationService.LearningInput input) {
        return reader.setLearning(SessionAccess.ticket(request), document, input);
    }

    @PostMapping(value="/ask", headers="Accept!=text/event-stream")
    Object ask(HttpServletResponse response, HttpServletRequest request, @PathVariable String document, @RequestBody ReaderService.Question input) {
        var trace = traces.start(response, "ask");
        return trace.run(() -> reader.ask(SessionAccess.ticket(request), document, input, false, null, trace,request.getHeader("Idempotency-Key")));
    }

    @PostMapping(value="/ask", headers="Accept=text/event-stream", produces="text/event-stream")
    ResponseEntity<SseEmitter> askStream(HttpServletResponse response, HttpServletRequest request, @PathVariable String document, @RequestBody ReaderService.Question input) {
        var ticket = SessionAccess.ticket(request);
        var trace = traces.start(response, "stream");
        String key=request.getHeader("Idempotency-Key");
        if (!streamSlots.tryAcquire()) {
            trace.event("end", Map.of("status", "error", "error", "busy", "http_status", 503));
            throw new ResponseStatusException(org.springframework.http.HttpStatus.SERVICE_UNAVAILABLE, "阅读助手繁忙，请稍后再试。");
        }
        var emitter = new SseEmitter(250_000L);
        var worker = Thread.ofVirtual().unstarted(() -> {
            java.util.function.BiConsumer<String, Object> send = (event, data) -> {
                try {
                    if (!event.equals("error")) access.require(ticket);
                    emitter.send(SseEmitter.event().name(event).data(data, org.springframework.http.MediaType.APPLICATION_JSON));
                } catch (IOException | IllegalStateException error) {
                    throw new java.io.UncheckedIOException(new IOException("Assistant stream closed", error));
                }
            };
            try {
                trace.run(() -> {
                    send.accept("result", reader.ask(ticket, document, input, false, send, trace,key));
                    return null;
                });
            } catch (java.io.UncheckedIOException disconnected) {
                // Closing the browser also closes the upstream response and its document grant.
            } catch (ResponseStatusException error) {
                try { send.accept("error", Map.of("message", error.getReason(), "status", error.getStatusCode().value())); }
                catch (java.io.UncheckedIOException disconnected) { }
            } catch (RuntimeException error) {
                org.slf4j.LoggerFactory.getLogger(ReaderController.class).error("Assistant stream failed", error);
                try { send.accept("error", Map.of("message", "阅读助手暂时无法回答，请重试。")); }
                catch (java.io.UncheckedIOException disconnected) { }
            } finally {
                streamSlots.release();
                emitter.complete();
            }
        });
        emitter.onTimeout(worker::interrupt);
        emitter.onError(error -> worker.interrupt());
        worker.start();
        return ResponseEntity.ok().header("Cache-Control", "private, no-store")
                .header("X-Accel-Buffering", "no").body(emitter);
    }

    @GetMapping("/citations/{answer}/{source}")
    Object citation(Principal user, @PathVariable String document, @PathVariable long answer, @PathVariable int source,
                    @RequestParam(name="parse", required=false) Long parse) {
        return reader.citation(user.getName(), document, answer, source, parse);
    }

    @DeleteMapping("/records/{answer}")
    Object deleteRecord(HttpServletRequest request, @PathVariable String document, @PathVariable @Min(1) long answer) {
        reader.deleteRecord(SessionAccess.ticket(request), document, answer);
        return Map.of("ok", true);
    }

    @GetMapping("/sections")
    Object sections(Principal user,@PathVariable String document,@RequestParam @Min(1) long parse,
                    @RequestParam(defaultValue="0") @Min(0) int offset,@RequestParam(defaultValue="80") @Min(1) @Max(80) int limit) {
        return ResponseEntity.ok().header("Cache-Control","private, no-store").body(reader.sections(user.getName(),document,parse,offset,limit));
    }

    @GetMapping("/search-hit")
    Object searchHit(Principal user,@PathVariable String document,@RequestParam @Min(1) long parse,
                     @RequestParam @Min(1) long paragraph,@RequestParam @NotBlank @Size(max=255) String q,
                     @RequestParam(required=false) Long targetParse) {
        return ResponseEntity.ok().header("Cache-Control","private, no-store").body(reader.searchHit(user.getName(),document,parse,paragraph,q,targetParse));
    }
}
