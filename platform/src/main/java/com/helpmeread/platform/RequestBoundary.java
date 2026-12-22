package com.helpmeread.platform;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.net.InetAddress;
import java.net.URI;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Collections;
import java.util.Enumeration;
import java.util.Locale;
import java.util.Set;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

/** Authenticate each loopback TLS terminator independently. Validate before Spring Session, CSRF, login and rate limiting. */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 5)
final class RequestBoundary extends OncePerRequestFilter {
    static final String TOOLS = "/api/internal/reader-tools";
    static final String DIRECT_TOOL = RequestBoundary.class.getName() + ".directTool";
    private static final String TOKEN = "X-Reader-Proxy-Token";
    private static final Set<String> FORWARDED = Set.of("x-forwarded-for","x-forwarded-proto");
    private static final String ENTRY = RequestBoundary.class.getName() + ".entry";
    static final String SESSION_ENTRY = "hmr.session.entry";
    private enum Entry { LOCAL, PUBLIC, ADMIN }
    private final boolean production;
    private final Endpoint reader;
    private final Endpoint admin;

    private static final class Endpoint {
        final URI site;
        final byte[] secret;
        final String authority;

        Endpoint(Environment env, String url, String token) {
            site = URI.create(env.getRequiredProperty(url));
            secret = env.getRequiredProperty(token).getBytes(StandardCharsets.UTF_8);
            authority = site.getHost() + (site.getPort()==-1 || site.getPort()==443 ? "" : ":"+site.getPort());
        }

        boolean matches(String host) {
            return authority.equalsIgnoreCase(host) || (site.getPort()==-1 || site.getPort()==443)
                    && (site.getHost()+":443").equalsIgnoreCase(host);
        }

        boolean authentic(String token) {
            return secret.length==64 && MessageDigest.isEqual(secret, token.getBytes(StandardCharsets.UTF_8));
        }
    }

    RequestBoundary(Environment env) {
        production = "production".equals(env.getProperty("READER_MODE"));
        reader = production ? new Endpoint(env,"READER_PUBLIC_URL","READER_PROXY_TOKEN") : null;
        admin = production && "true".equals(env.getProperty("READER_ADMIN_ENABLED"))
                ? new Endpoint(env,"READER_ADMIN_URL","READER_ADMIN_PROXY_TOKEN") : null;
    }

    static final String READER_COOKIE = "HMR_SESSION";
    static final String ADMIN_COOKIE = "__Host-HMR_ADMIN_SESSION";

    static boolean localEntry(HttpServletRequest request) {
        return request.getAttribute(ENTRY)==Entry.LOCAL;
    }

    static boolean privateEntry(HttpServletRequest request) {
        return request.getAttribute(ENTRY)==Entry.ADMIN;
    }

    static boolean managementAllowed(HttpServletRequest request) {
        Object entry = request.getAttribute(ENTRY);
        return entry==Entry.LOCAL || entry==Entry.ADMIN;
    }

    // Keep pre-upgrade sessions on the reader side. Never import them into the private entry.
    static void bindSession(HttpServletRequest request) {
        if (request.getAttribute(ENTRY) instanceof Entry entry && entry!=Entry.LOCAL) {
            var session = request.getSession();
            if (session.getAttribute(SESSION_ENTRY)==null) session.setAttribute(SESSION_ENTRY, entry.name());
            if (entry==Entry.ADMIN) session.setMaxInactiveInterval(900);
        }
    }

    static boolean matchesSession(HttpServletRequest request, Object marker) {
        Object entry = request.getAttribute(ENTRY);
        if (entry==Entry.ADMIN) return Entry.ADMIN.name().equals(marker);
        return marker==null || Entry.PUBLIC.name().equals(marker);
    }

    @Override protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                              FilterChain chain) throws IOException, ServletException {
        String path = request.getServletPath();
        boolean tool = path.equals(TOOLS);
        boolean proxy = production && !tool;
        headers(response, path);
        if (!"127.0.0.1".equals(request.getRemoteAddr()) || !validHeaders(request, proxy)) {
            reject(response, "PROXY"); return;
        }
        String host = request.getHeader("Host");
        String expected;
        Entry entry = Entry.LOCAL;
        if (tool || !production) {
            int port = request.getLocalPort();
            boolean standard = port==(request.isSecure() ? 443 : 80);
            String name = host!=null && host.toLowerCase(Locale.ROOT).startsWith("localhost") ? "localhost" : "127.0.0.1";
            if (!(name+":"+port).equalsIgnoreCase(host) && !(standard && name.equalsIgnoreCase(host))) {
                reject(response, "HOST"); return;
            }
            expected = request.getScheme()+"://"+name+(standard ? "" : ":"+port);
            if (tool) {
                if (!request.getMethod().equals("POST") || !TOOLS.equals(request.getRequestURI())
                        || request.getHeader("Origin")!=null || request.getHeader("Sec-Fetch-Site")!=null
                        || request.getHeader("Cookie")!=null || request.getHeader("Referer")!=null
                        || request.getQueryString()!=null) {
                    reject(response, "REQUEST_ORIGIN"); return;
                }
                request.setAttribute(DIRECT_TOOL, true);
                chain.doFilter(request,response);
                return;
            }
        } else {
            String client = clientAddress(request.getHeader("X-Forwarded-For"));
            String token = request.getHeader(TOKEN);
            if (client==null || !"https".equals(request.getHeader("X-Forwarded-Proto"))
                    || token==null) {
                reject(response, "PROXY"); return;
            }
            Endpoint endpoint = reader.matches(host) ? reader : admin!=null && admin.matches(host) ? admin : null;
            if (endpoint==null) {
                reject(response, "HOST"); return;
            }
            if (!endpoint.authentic(token)) {
                reject(response, "PROXY"); return;
            }
            entry = endpoint==admin ? Entry.ADMIN : Entry.PUBLIC;
            expected = "https://" + endpoint.authority;
            request = new SecureRequest(request,client,endpoint);
            response.setHeader("Strict-Transport-Security","max-age=86400");
        }
        if (!sameOrigin(request,expected)) {
            reject(response, "REQUEST_ORIGIN"); return;
        }
        if (production && !allowed(entry,request,path)) {
            reject(response, "ENTRY_FORBIDDEN"); return;
        }
        // Reject ambiguous Cookie headers before Spring Session can choose a session.
        if (production && request.getCookies()!=null) {
            String own = entry==Entry.ADMIN ? ADMIN_COOKIE : READER_COOKIE;
            int count = 0;
            for (var cookie : request.getCookies()) {
                String name = cookie.getName();
                if (!name.equals(ADMIN_COOKIE) && !name.equals(READER_COOKIE)) continue;
                if (!name.equals(own) || ++count>1) {
                    if (path.equals("/api/v1/auth/session")) response.setStatus(401);
                    else reject(response,"ENTRY_SESSION");
                    return;
                }
            }
        }
        if (entry==Entry.ADMIN) {
            response.setHeader("Cache-Control","private, no-store");
            response.setHeader("Referrer-Policy","no-referrer");
            response.setHeader("X-Robots-Tag","noindex, nofollow");
            response.setHeader("Content-Security-Policy","default-src 'none'; script-src 'self'; style-src 'self'; "
                    + "img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        }
        request.setAttribute(ENTRY,entry);
        chain.doFilter(request,response);
    }

    static final String CONSOLE_JS = "/console/console.js";
    static final String CONSOLE_CSS = "/console/console.css";
    private static final Set<String> PUBLIC_PAGES = Set.of("/", "/index.html", "/library.html", "/home-preview.html",
            "/pdf-page.js", "/platform-reader.js", "/flow-document.js", "/flow-content.js", "/document-layout.js",
            "/text-ranges.js", "/reading-position.js", "/reader-progress.js", "/reader-settings.js", "/markdown-editor.js",
            "/reader-motion.js", "/reader-controls.js", "/reader-controls.css", "/reader.css", "/typography.css");

    private static boolean allowed(Entry entry, HttpServletRequest request, String path) {
        String method = request.getMethod();
        boolean get = "GET".equals(method);
        boolean post = "POST".equals(method);
        // Use only canonical spellings for the small shared and administrative surface.
        if (path.equals(request.getRequestURI())) {
            if (get && (path.equals("/api/v1/auth/csrf") || path.equals("/api/v1/auth/session"))) return true;
            if (post && (path.equals("/api/v1/auth/login") || path.equals("/api/v1/auth/logout"))) return true;
            if (entry==Entry.ADMIN)
                return get && (path.equals("/") || path.equals(CONSOLE_JS) || path.equals(CONSOLE_CSS)
                        || path.equals("/api/v1/admin/membership")) || post && path.equals("/api/v1/admin/action");
        }
        if (entry!=Entry.PUBLIC) return false;
        if (path.startsWith("/api/v1/")) {
            String resource = path.substring("/api/v1/".length());
            return switch (resource.split("/",2)[0]) {
                case "auth" -> post && Set.of("auth/invite","auth/code","auth/prove","auth/register",
                        "auth/forgot","auth/reset","auth/cancel-deletion").contains(resource);
                case "me","documents","folders","learning","libraries" -> true;
                default -> false;
            };
        }
        return (get || "HEAD".equals(method)) && (PUBLIC_PAGES.contains(path) || path.startsWith("/read/")
                || path.startsWith("/assets/") || path.startsWith("/videos/") || path.startsWith("/fonts/")
                || path.startsWith("/react-build/") || path.startsWith("/vendor/") || path.startsWith("/pdfjs-assets/"));
    }

    private static boolean validHeaders(HttpServletRequest request, boolean proxy) {
        var names = request.getHeaderNames();
        while (names.hasMoreElements()) {
            String name = names.nextElement().toLowerCase(Locale.ROOT);
            boolean forwarded = name.equals("forwarded") || name.equals("x-real-ip") || name.startsWith("x-forwarded-")
                    || name.equalsIgnoreCase(TOKEN);
            if (forwarded && (!proxy || !(FORWARDED.contains(name) || name.equalsIgnoreCase(TOKEN)))) return false;
            if (forwarded || name.equals("host") || name.equals("origin") || name.equals("referer")
                    || name.equals("sec-fetch-site")) {
                var values = request.getHeaders(name);
                values.nextElement();
                if (values.hasMoreElements()) return false;
            }
        }
        return true;
    }

    private boolean sameOrigin(HttpServletRequest request, String expected) {
        boolean write = !Set.of("GET","HEAD","OPTIONS").contains(request.getMethod());
        if (!write && !request.getServletPath().startsWith("/api/")) return true;
        String origin = request.getHeader("Origin");
        if (origin==null && production && write) return false;
        if (origin!=null && !matchesOrigin(origin,expected)) return false;
        String fetch = request.getHeader("Sec-Fetch-Site");
        if (fetch!=null && !fetch.equals("same-origin") && (write || !fetch.equals("none"))) return false;
        String ref = request.getHeader("Referer");
        if (ref==null) return true;
        try {
            URI uri = URI.create(ref);
            return uri.getHost()!=null && uri.getUserInfo()==null && uri.getFragment()==null
                    && matchesOrigin(uri.getScheme()+"://"+uri.getRawAuthority(),expected);
        } catch (IllegalArgumentException invalid) {
            return false;
        }
    }

    private static boolean matchesOrigin(String value, String expected) {
        if (expected.equalsIgnoreCase(value)) return true;
        if (URI.create(expected).getPort()!=-1) return false;
        return (expected + (expected.startsWith("https:") ? ":443" : ":80")).equalsIgnoreCase(value);
    }

    // Only literal addresses. No host lookups, lists, zones, port suffixes or abbreviated IPv4.
    private static String clientAddress(String value) {
        if (value==null || value.length()>45) return null;
        if (value.contains(":")) {
            if (!value.matches("[0-9a-fA-F:.]+")) return null;
        } else {
            if (!value.matches("(?:0|[1-9][0-9]{0,2})(?:\\.(?:0|[1-9][0-9]{0,2})){3}")) return null;
            for (String octet : value.split("\\.")) if (Integer.parseInt(octet)>255) return null;
            return value;
        }
        try {
            return InetAddress.getByName(value).getHostAddress();
        } catch (UnknownHostException invalid) {
            return null;
        }
    }

    private static void headers(HttpServletResponse response, String path) {
        response.setHeader("X-Content-Type-Options","nosniff");
        response.setHeader("X-Frame-Options","DENY");
        response.setHeader("Referrer-Policy","same-origin");
        response.setHeader("Permissions-Policy","camera=(), microphone=(), geolocation=(), payment=(), usb=()");
        response.setHeader("Cross-Origin-Opener-Policy","same-origin");
        // Only these public scripts are loaded from the reader's sandboxed, opaque-origin srcdoc.
        if (!path.equals("/assets/mermaid-frame.js") && !path.equals("/assets/flow-frame.js"))
            response.setHeader("Cross-Origin-Resource-Policy","same-origin");
        if (path.startsWith("/api/")) response.setHeader("Cache-Control","private, no-store");
    }

    static void reject(HttpServletResponse response, String code) throws IOException {
        response.setHeader("Content-Security-Policy","default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
        response.setHeader("Cache-Control","private, no-store");
        SecurityConfiguration.json(response,403,"{\"code\":\""+code+"\",\"error\":\"请求来源未通过验证。\"}");
    }

    private static final class SecureRequest extends HttpServletRequestWrapper {
        private final String client;
        private final Endpoint endpoint;
        SecureRequest(HttpServletRequest request, String client, Endpoint endpoint) {
            super(request);
            this.client = client;
            this.endpoint = endpoint;
        }
        @Override public String getRemoteAddr() { return client; }
        @Override public String getRemoteHost() { return client; }
        @Override public boolean isSecure() { return true; }
        @Override public String getScheme() { return "https"; }
        @Override public String getServerName() { return endpoint.site.getHost(); }
        @Override public int getServerPort() { return endpoint.site.getPort()==-1 ? 443 : endpoint.site.getPort(); }
        @Override public StringBuffer getRequestURL() {
            return new StringBuffer("https://").append(endpoint.authority).append(getRequestURI());
        }
        @Override public String getHeader(String name) {
            return TOKEN.equalsIgnoreCase(name) ? null : super.getHeader(name);
        }
        @Override public Enumeration<String> getHeaders(String name) {
            return TOKEN.equalsIgnoreCase(name) ? Collections.emptyEnumeration() : super.getHeaders(name);
        }
        @Override public Enumeration<String> getHeaderNames() {
            var names = Collections.list(super.getHeaderNames());
            names.removeIf(TOKEN::equalsIgnoreCase);
            return Collections.enumeration(names);
        }
    }
}
