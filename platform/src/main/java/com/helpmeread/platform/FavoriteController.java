package com.helpmeread.platform;

import jakarta.validation.Valid;
import jakarta.validation.constraints.Size;
import jakarta.servlet.http.HttpServletRequest;
import java.security.Principal;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api/v1")
public class FavoriteController {
    private final FavoriteService favorites;

    public FavoriteController(FavoriteService favorites) {
        this.favorites = favorites;
    }

    public record FavoriteInput(@Size(max=36) String folderId, @Size(max=100) String newFolderName) {}

    @GetMapping("/documents/{id}/favorite")
    ResponseEntity<FavoriteService.Favorite> get(Principal user, @PathVariable String id) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(favorites.get(user.getName(), id));
    }

    @PutMapping("/documents/{id}/favorite")
    FavoriteService.Favorite save(HttpServletRequest request, @PathVariable String id, @Valid @RequestBody(required=false) FavoriteInput input) {
        if (input != null && (input.folderId() != null || input.newFolderName() != null)) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "收藏与文件夹已分开，请刷新页面。");
        }
        return favorites.set(SessionAccess.ticket(request), id, true);
    }

    @DeleteMapping("/documents/{id}/favorite")
    FavoriteService.Favorite remove(HttpServletRequest request, @PathVariable String id) {
        return favorites.set(SessionAccess.ticket(request), id, false);
    }
}
