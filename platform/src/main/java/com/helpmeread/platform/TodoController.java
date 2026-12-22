package com.helpmeread.platform;

import jakarta.servlet.http.HttpServletRequest;
import java.security.Principal;
import java.util.Map;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/v1/documents/{document}/todos")
public class TodoController {
    public record NewTodo(@NotBlank @Size(max=500) String text, ReaderService.Question source) {}
    public record Completion(@NotNull Boolean completed, @Min(1) long revision) {}
    private final TodoService todos;

    public TodoController(TodoService todos) { this.todos = todos; }

    @GetMapping
    Object list(Principal user, @PathVariable String document) { return todos.list(user.getName(), document); }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    Object create(HttpServletRequest request, @PathVariable String document, @Valid @RequestBody NewTodo input) {
        return todos.create(SessionAccess.ticket(request), document, input.text(), input.source());
    }

    @GetMapping("/{id}/source")
    Object source(Principal user, @PathVariable String document, @PathVariable String id, @RequestParam(required=false) Long parse) {
        return todos.source(user.getName(), document, id, parse);
    }

    @PatchMapping("/{id}")
    Object complete(HttpServletRequest request, @PathVariable String document, @PathVariable String id, @Valid @RequestBody Completion input) {
        return todos.complete(SessionAccess.ticket(request), document, id, input.completed(), input.revision());
    }

    @DeleteMapping("/{id}")
    Object delete(HttpServletRequest request, @PathVariable String document, @PathVariable String id, @RequestParam @Min(1) long revision) {
        todos.delete(SessionAccess.ticket(request), document, id, revision);
        return Map.of("ok", true);
    }
}
