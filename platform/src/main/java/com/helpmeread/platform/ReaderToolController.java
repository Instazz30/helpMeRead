package com.helpmeread.platform;

import jakarta.servlet.http.HttpServletRequest;
import java.util.Map;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class ReaderToolController {
    public record Call(@NotNull @Pattern(regexp="[a-f0-9]{64}") String context_id,@NotBlank @Size(max=40) String tool,@NotNull Map<String,Object> arguments) {}
    private final ReaderContextService contexts;
    private final InternalAccess internal;
    ReaderToolController(ReaderContextService contexts, InternalAccess internal) {
        this.contexts=contexts;
        this.internal=internal;
    }
    @PostMapping(RequestBoundary.TOOLS)
    Object call(HttpServletRequest request,@Valid @RequestBody Call input) {
        if (!internal.allows(request))
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED,"内部工具认证失败。");
        return ResponseEntity.ok().header("Cache-Control","no-store").body(contexts.call(input.context_id(),input.tool(),input.arguments()));
    }
}
