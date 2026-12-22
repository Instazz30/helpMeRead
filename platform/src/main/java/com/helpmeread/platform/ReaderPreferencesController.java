package com.helpmeread.platform;

import jakarta.servlet.http.HttpServletRequest;
import java.security.Principal;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/v1/me/reading-settings")
public class ReaderPreferencesController {
    public record Patch(@NotNull @Pattern(regexp="[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}") String accountId,
                        @Min(0) long revision,
                        @NotNull @Pattern(regexp="[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}") String clientId,
                        @Min(1) long sequence,
                        @Pattern(regexp="system|light|dark") String theme,
                        Integer fontSize,
                        @Pattern(regexp="compact|standard|wide") String width) {}
    private final ReaderPreferencesService preferences;

    public ReaderPreferencesController(ReaderPreferencesService preferences) { this.preferences = preferences; }

    @GetMapping
    Object read(Principal user) {
        return ResponseEntity.ok().header("Cache-Control", "private, no-store").body(preferences.read(user.getName()));
    }

    @PatchMapping
    Object save(HttpServletRequest request, @Valid @RequestBody Patch input) {
        return ResponseEntity.ok().header("Cache-Control", "private, no-store").body(preferences.save(SessionAccess.ticket(request), input));
    }
}
