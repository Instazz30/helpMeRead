package com.helpmeread.platform;

import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.Size;
import jakarta.servlet.http.HttpServletRequest;
import java.security.Principal;
import java.util.List;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/v1")
public class FolderController {
    private final FolderService folders;

    public FolderController(FolderService folders) {
        this.folders = folders;
    }

    public record FolderInput(@NotBlank @Size(max=100) String name, @Size(max=36) String documentId) {}
    public record RenameInput(@NotBlank @Size(max=100) String name) {}

    @PostMapping("/folders")
    @ResponseStatus(HttpStatus.CREATED)
    Object createFolder(HttpServletRequest request, @Valid @RequestBody FolderInput input) {
        return folders.createFolder(SessionAccess.ticket(request), input.name(), input.documentId());
    }

    public record Members(@NotEmpty @Size(max=100) List<@NotBlank @Size(max=36) String> documentIds) {}

    @PutMapping("/folders/{id}/documents")
    Object addMembers(HttpServletRequest request, @PathVariable String id, @Valid @RequestBody Members members) {
        folders.addMembers(SessionAccess.ticket(request), id, members.documentIds());
        return Map.of("ok", true);
    }

    @DeleteMapping("/folders/{id}/documents/{document}")
    Object removeMember(HttpServletRequest request, @PathVariable String id, @PathVariable String document) {
        folders.removeMember(SessionAccess.ticket(request), id, document);
        return Map.of("ok", true);
    }

    @DeleteMapping("/folders/{id}")
    Object deleteFolder(HttpServletRequest request, @PathVariable String id, @RequestParam(defaultValue="false") boolean keepDocuments) {
        folders.deleteFolder(SessionAccess.ticket(request), id, keepDocuments);
        return Map.of("ok", true);
    }

    @GetMapping("/folders")
    ResponseEntity<?> folders(Principal user) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(folders.folders(user.getName()));
    }

    @GetMapping("/folders/previews")
    ResponseEntity<?> previews(Principal user) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(folders.previews(user.getName()));
    }

    @PatchMapping("/folders/{id}")
    FolderService.Folder renameFolder(HttpServletRequest request, @PathVariable String id,
                                      @Valid @RequestBody RenameInput input) {
        return folders.renameFolder(SessionAccess.ticket(request), id, input.name());
    }

    public record StarInput(@NotNull Boolean starred) {}

    @PutMapping("/folders/{id}/star")
    FolderService.Folder starFolder(HttpServletRequest request, @PathVariable String id, @Valid @RequestBody StarInput input) {
        return folders.starFolder(SessionAccess.ticket(request), id, input.starred());
    }

}
