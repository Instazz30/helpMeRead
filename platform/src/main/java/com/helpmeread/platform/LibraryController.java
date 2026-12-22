package com.helpmeread.platform;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import jakarta.servlet.http.HttpServletRequest;
import java.security.Principal;
import java.util.Map;
import jakarta.validation.constraints.Max;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import org.springframework.core.io.FileSystemResource;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.multipart.MultipartFile;

@Validated
@RestController
@RequestMapping("/api/v1")
public class LibraryController {
    private final LibraryService libraries;
    private final FileStorage storage;
    private final LibrarySearchService search;
    private final LearningService learning;

    public LibraryController(LibraryService libraries, FileStorage storage, LibrarySearchService search, LearningService learning) {
        this.learning = learning;
        this.libraries = libraries;
        this.storage = storage;
        this.search=search;
    }

    public record DocumentInput(@NotBlank @Size(max=255) String name, String folderId, @Min(1) long revision) {}

    @GetMapping("/libraries")
    Object libraries(Principal user) { return java.util.List.of(libraries.library(user.getName())); }

    @GetMapping("/learning/{view}")
    Object learning(Principal user, @PathVariable @Pattern(regexp="notes|chats|todos") String view,
                    @RequestParam(required=false) @Size(max=36) String documentId,
                    @RequestParam(defaultValue="") @Size(max=255) String q,
                    @RequestParam(defaultValue="0") @Min(0) int offset) {
        return ResponseEntity.ok().header(HttpHeaders.CACHE_CONTROL, "private, no-store")
                .body(learning.list(libraries.libraryId(user.getName()), view, documentId, q.strip(), offset));
    }

    @GetMapping("/documents")
    Object documents(Principal user, @RequestParam(required=false) String folderId,
                     @RequestParam(defaultValue="100") @Min(1) @Max(100) int limit,
                     @RequestParam(required=false) @Size(max=255) String q, @RequestParam(defaultValue="0") @Min(0) int offset,
                     @RequestParam(defaultValue="all") @Pattern(regexp="all|recent|favorites") String view) {
        return ResponseEntity.ok().header(HttpHeaders.CACHE_CONTROL, "private, no-store")
                .body(search.enrich(user.getName(), libraries.documents(user.getName(), folderId, q, offset, view, limit), q));
    }

    @GetMapping("/documents/{id}")
    Object document(Principal user, @PathVariable String id) {
        Map<String, Object> doc = libraries.document(user.getName(), id);
        doc.remove("objectKey");
        return doc;
    }

    @PostMapping("/documents")
    @ResponseStatus(HttpStatus.CREATED)
    Object upload(HttpServletRequest request, @RequestParam MultipartFile file, @RequestParam(required=false) String folderId, @RequestHeader(value="Idempotency-Key",required=false) String key) throws IOException {
        return libraries.upload(SessionAccess.ticket(request), file, folderId,key);
    }

    @PatchMapping("/documents/{id}")
    Object update(HttpServletRequest request, @PathVariable String id, @Valid @RequestBody DocumentInput input) {
        Map<String, Object> doc = libraries.update(SessionAccess.ticket(request), id, input.name(), input.folderId(), input.revision());
        doc.remove("objectKey");
        return doc;
    }

    @DeleteMapping("/documents/{id}")
    Object delete(HttpServletRequest request, @PathVariable String id, @RequestParam @Min(1) long revision) {
        libraries.delete(SessionAccess.ticket(request), id, revision);
        return Map.of("ok", true);
    }

    @GetMapping("/documents/{id}/file")
    ResponseEntity<?> download(Principal user, @PathVariable String id) throws IOException {
        Map<String, Object> doc = libraries.document(user.getName(), id);
        var path = storage.path((String) doc.get("objectKey"));
        if (!Files.isRegularFile(path)) throw LibraryService.missing();
        return ResponseEntity.ok().contentType(MediaType.APPLICATION_OCTET_STREAM)
                .header(HttpHeaders.CACHE_CONTROL, "private, no-store")
                .header(HttpHeaders.CONTENT_DISPOSITION, ContentDisposition.attachment()
                        .filename((String) doc.get("name"), StandardCharsets.UTF_8).build().toString())
                .contentLength(Files.size(path)).body(new FileSystemResource(path));
    }
}
