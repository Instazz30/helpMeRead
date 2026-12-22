package com.helpmeread.platform;

import jakarta.servlet.http.HttpServletRequest;
import java.security.Principal;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/v1/documents/{document}/reader/progress")
public class ReadingProgressController {
    public record Write(@NotNull ReaderService.ReadingPoint position, @Min(0) long revision,
                        @NotNull @Pattern(regexp="[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}") String clientId, @Min(1) long sequence) {}
    public record Visit(@Min(1) long parseId) {}
    private final ReadingProgressService progress;
    public ReadingProgressController(ReadingProgressService progress) { this.progress = progress; }

    @GetMapping
    Object read(Principal user, @PathVariable String document, @RequestParam(required=false) Long parse) {
        return ResponseEntity.ok().header("Cache-Control", "private, no-store").body(progress.read(user.getName(), document, parse));
    }

    @PostMapping
    Object save(HttpServletRequest request, @PathVariable String document, @Valid @RequestBody Write input) {
        return progress.save(SessionAccess.ticket(request), document, input);
    }

    @PostMapping("/visit")
    Object visit(HttpServletRequest request, @PathVariable String document, @Valid @RequestBody Visit input) {
        progress.visit(SessionAccess.ticket(request), document, input.parseId());
        return java.util.Map.of("ok", true);
    }
}
