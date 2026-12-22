package com.helpmeread.platform;

import java.io.IOException;
import java.util.zip.ZipInputStream;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.ResponseBody;
import jakarta.servlet.http.HttpServletRequest;

@Controller
public class ReaderAssetsController {
    private final LibraryService libraries;

    public ReaderAssetsController(LibraryService libraries) { this.libraries = libraries; }

    // These classpath roots are outside static/ and reader-web/. Never resolve arbitrary filenames here.
    @GetMapping({"/", RequestBoundary.CONSOLE_JS, RequestBoundary.CONSOLE_CSS, "/assets/home.js",
            "/assets/account.css", "/react-build/library.js"})
    @ResponseBody
    ResponseEntity<?> entry(HttpServletRequest request) {
        boolean local = RequestBoundary.localEntry(request);
        boolean admin = RequestBoundary.privateEntry(request);
        String path = request.getServletPath();
        String resource = switch (path) {
            case "/" -> admin ? "private-ui/index.html" : "static/index.html";
            case RequestBoundary.CONSOLE_JS -> admin ? "private-ui/console.js" : null;
            case RequestBoundary.CONSOLE_CSS -> admin ? "private-ui/console.css" : null;
            case "/assets/home.js" -> local ? "local-ui/home.js" : "static/assets/home.js";
            case "/assets/account.css" -> local ? "local-ui/account.css" : "static/assets/account.css";
            case "/react-build/library.js" -> local ? "local-ui/library.js" : "reader-web/react-build/library.js";
            default -> null;
        };
        if (resource==null) throw LibraryService.missing();
        String type = resource.endsWith(".html") ? "text/html" : resource.endsWith(".css") ? "text/css" : "text/javascript";
        return ResponseEntity.ok().header("Cache-Control","private, no-store")
                .header("Content-Type",type+";charset=UTF-8").body(new ClassPathResource(resource));
    }

    @GetMapping("/home-preview.html")
    @ResponseBody
    ResponseEntity<?> homePreview() {
        return ResponseEntity.ok().header("Content-Type", "text/html;charset=UTF-8")
                .body(new ClassPathResource("static/index.html"));
    }
    @GetMapping("/read/{documentId}")
    @ResponseBody
    ResponseEntity<?> reader(@PathVariable String documentId, java.security.Principal user) {
        libraries.document(user.getName(), documentId);
        return ResponseEntity.ok().header("Content-Type", "text/html;charset=UTF-8")
                .header("Cache-Control", "private, no-store").body(new ClassPathResource("reader-web/index.html"));
    }

    @GetMapping({"/react-build/reader.js", "/pdf-page.js", "/platform-reader.js", "/flow-document.js", "/react-build/layout-worker.js", "/react-build/chart-worker.js", "/react-build/data-table.js", "/flow-content.js", "/document-layout.js", "/text-ranges.js", "/reading-position.js", "/reader-progress.js", "/reader-settings.js", "/markdown-editor.js", "/reader-motion.js", "/reader-controls.js", "/reader-controls.css", "/reader.css", "/typography.css", "/fonts/outfit-latin.woff2", "/vendor/**"})
    @ResponseBody
    ResponseEntity<?> asset(HttpServletRequest request) {
        String name = request.getRequestURI().substring(1);
        if (name.contains("..") || name.contains("\\") || name.endsWith("resources.zip")) throw LibraryService.missing();
        var resource = new ClassPathResource("reader-web/" + name);
        if (!resource.exists()) throw LibraryService.missing();
        String mime = name.endsWith(".css") ? "text/css"
                : name.endsWith(".woff2") ? "font/woff2"
                : name.endsWith(".js") || name.endsWith(".mjs") ? "text/javascript" : "application/octet-stream";
        var response = ResponseEntity.ok().header("Content-Type", mime);
        if (name.equals("react-build/layout-worker.js") || name.equals("react-build/chart-worker.js")) {
            response.header("Content-Security-Policy", "default-src 'none'; script-src 'wasm-unsafe-eval'");
        }
        return response.body(resource);
    }

    @GetMapping("/pdfjs-assets/**")
    @ResponseBody
    ResponseEntity<?> pdfAsset(HttpServletRequest request) throws IOException {
        String name = request.getRequestURI().substring("/pdfjs-assets/".length());
        if (name.contains("..") || name.contains("\\")) throw LibraryService.missing();
        try (var zip = new ZipInputStream(new ClassPathResource("reader-web/vendor/resources.zip").getInputStream())) {
            java.util.zip.ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                if (entry.getName().equals(name)) {
                    return ResponseEntity.ok().header("Content-Type", name.endsWith(".wasm") ? "application/wasm" : "application/octet-stream")
                            .body(zip.readAllBytes());
                }
            }
        }
        throw LibraryService.missing();
    }
}
