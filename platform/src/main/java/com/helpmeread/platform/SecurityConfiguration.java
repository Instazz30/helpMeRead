package com.helpmeread.platform;

import java.io.IOException;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.DependsOn;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.core.userdetails.UsernameNotFoundException;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.crypto.password.Pbkdf2PasswordEncoder;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.savedrequest.NullRequestCache;
import org.springframework.session.jdbc.config.annotation.web.http.EnableJdbcHttpSession;
import org.springframework.session.web.http.DefaultCookieSerializer;
import jakarta.servlet.http.HttpServletResponse;

@Configuration
@EnableJdbcHttpSession(maxInactiveIntervalInSeconds = 1209600)
@DependsOn("flyway")
public class SecurityConfiguration {
    static void json(HttpServletResponse response, int status, String body) throws IOException {
        response.setStatus(status);
        response.setContentType("application/json;charset=UTF-8");
        response.getWriter().write(body);
    }

    static String device(String agent) {
        String ua=agent==null?"":agent;
        String browser=ua.contains("Edg/")?"Edge":ua.contains("Firefox")?"Firefox":
                ua.contains("Chrome")||ua.contains("CriOS")?"Chrome":ua.contains("Safari")?"Safari":"其他浏览器";
        String os=ua.contains("Android")?"Android":ua.contains("iPhone")?"iPhone":ua.contains("iPad")?"iPad":
                ua.contains("Windows")?"Windows":ua.contains("Macintosh")?"macOS":ua.contains("Linux")?"Linux":"未知系统";
        return browser+" · "+os;
    }

    @Bean
    PasswordEncoder passwordEncoder() {
        return Pbkdf2PasswordEncoder.defaultsForSpringSecurity_v5_8();
    }

    @Bean
    UserDetailsService userDetailsService(JdbcTemplate jdbc) {
        return email -> jdbc.query("""
                SELECT id,password_hash,security_version FROM users WHERE email=?
                """, (rs, row) -> new SessionAccess.Identity(rs.getString("id"), rs.getString("password_hash"),
                        rs.getLong("security_version")), AccountService.normalizeEmail(email))
                .stream().findFirst().orElseThrow(() -> new UsernameNotFoundException("账号不存在"));
    }

    @Bean
    DefaultCookieSerializer cookieSerializer(@Value("${reader.secure-cookie}") boolean secure) {
        var admin = new DefaultCookieSerializer();
        admin.setCookieName(RequestBoundary.ADMIN_COOKIE);
        admin.setUseHttpOnlyCookie(true);
        admin.setUseSecureCookie(true);
        admin.setSameSite("Strict");
        admin.setCookiePath("/");
        DefaultCookieSerializer cookie = new DefaultCookieSerializer() {
            @Override
            public java.util.List<String> readCookieValues(jakarta.servlet.http.HttpServletRequest request) {
                return RequestBoundary.privateEntry(request) ? admin.readCookieValues(request) : super.readCookieValues(request);
            }

            @Override
            public void writeCookieValue(org.springframework.session.web.http.CookieSerializer.CookieValue value) {
                if (RequestBoundary.privateEntry(value.getRequest())) {
                    admin.writeCookieValue(value);
                    return;
                }
                if (Boolean.TRUE.equals(value.getRequest().getAttribute("rememberLogin")) && !value.getCookieValue().isEmpty())
                    value.setCookieMaxAge(1209600);
                super.writeCookieValue(value);
            }
        };
        cookie.setCookieName(RequestBoundary.READER_COOKIE);
        cookie.setUseHttpOnlyCookie(true);
        cookie.setUseSecureCookie(secure);
        cookie.setSameSite("Lax");
        cookie.setCookiePath("/");
        return cookie;
    }

    @Bean
    SecurityFilterChain security(HttpSecurity http, SessionAccess access, JdbcTemplate db, AccountLimits limits,AdminAlerts alerts,
                                 SecurityMail mail, AccountDeletion deletion, tools.jackson.databind.ObjectMapper mapper, @Value("${READER_APPEAL_CONTACT:请联系邀请人复核}") String appeal, InternalAccess internal) throws Exception {
        var entryGate = new org.springframework.web.filter.OncePerRequestFilter() {
            @Override protected void doFilterInternal(jakarta.servlet.http.HttpServletRequest request,
                    jakarta.servlet.http.HttpServletResponse response,jakarta.servlet.FilterChain chain)
                    throws java.io.IOException,jakarta.servlet.ServletException {
                String path = request.getServletPath();
                // The polling endpoint reads the repository directly to avoid extending idle time.
                if (!path.equals(RequestBoundary.TOOLS) &&
                        !(path.equals("/api/v1/auth/session") && request.getMethod().equals("GET"))) {
                    var session = request.getSession(false);
                    if (session!=null) {
                        Object marker = session.getAttribute(RequestBoundary.SESSION_ENTRY);
                        // A CSRF rejection can create an anonymous session before the first token fetch.
                        if ((marker!=null || session.getAttribute(
                                org.springframework.security.web.context.HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY)!=null)
                                && !RequestBoundary.matchesSession(request,marker)) {
                            RequestBoundary.reject(response,"ENTRY_SESSION"); return;
                        }
                    }
                }
                chain.doFilter(request,response);
            }
        };
        var identityGate=new org.springframework.web.filter.OncePerRequestFilter() {
            @Override protected void doFilterInternal(jakarta.servlet.http.HttpServletRequest request,
                    jakarta.servlet.http.HttpServletResponse response,jakarta.servlet.FilterChain chain) throws java.io.IOException,jakarta.servlet.ServletException {
                String path = request.getServletPath();
                if (path.equals("/api/v1/auth/session") && request.getMethod().equals("GET")) {
                    response.setHeader("Cache-Control", "private, no-store");
                    response.setStatus(access.stillSignedIn(request) ? 204 : 401);
                    return;
                }
                if ("POST".equals(request.getMethod()) && (path.startsWith("/api/v1/auth/") || path.startsWith("/api/v1/me/email/")) && !path.endsWith("/logout")) {
                    try {
                        String scope = RequestBoundary.privateEntry(request) ? "admin:" : "";
                        limits.take(scope+"global",1200,60);
                        limits.take(scope+"source:"+request.getRemoteAddr(),90,60);
                        if (path.equals("/api/v1/auth/login")) {
                            if (!RequestBoundary.privateEntry(request) && !"v1".equals(request.getParameter("agreement"))) {
                                json(response,400,"{\"error\":\"请刷新页面，阅读并同意最新版用户服务协议和隐私政策。\"}"); return;
                            }
                            String email=AccountService.normalizeEmail(java.util.Objects.toString(request.getParameter("email"),""));
                            if (email.length()>254 || java.util.Objects.toString(request.getParameter("password"),"").length()>128) {
                                json(response,401,"{\"error\":\"邮箱或密码不正确。\"}"); return;
                            }
                            limits.take(scope+"login:"+email,5,60);
                            limits.take(scope+"extended:"+email,15,900);
                        }
                    } catch (org.springframework.web.server.ResponseStatusException ex) {
                        json(response,429,"{\"error\":\""+ex.getReason()+"\"}"); return;
                    }
                }
                if (!path.equals(RequestBoundary.TOOLS)) {
                    var auth = SecurityContextHolder.getContext().getAuthentication();
                    if (auth != null && auth.isAuthenticated()) {
                        var session = request.getSession(false);
                        var ticket = session != null && auth.getPrincipal() instanceof SessionAccess.Identity identity
                                ? access.issue(identity, session.getId(), RequestBoundary.privateEntry(request)) : null;
                        if (ticket == null || !access.valid(ticket, false)) {
                            SecurityContextHolder.clearContext();
                            if (session != null) session.invalidate();
                            if (path.startsWith("/api/") && !path.startsWith("/api/v1/auth/")) {
                                json(response,401,"{\"error\":\"登录已失效，请重新登录。\"}");
                            } else {
                                chain.doFilter(request,response);
                            }
                            return;
                        }
                        request.setAttribute(SessionAccess.Ticket.class.getName(), ticket);
                        String expected = request.getHeader("X-Reader-Account");
                        boolean write = !java.util.Set.of("GET","HEAD","OPTIONS").contains(request.getMethod());
                        if (path.startsWith("/api/v1/") && (expected != null ||
                                (write && !path.startsWith("/api/v1/auth/"))) && !ticket.userId.equals(expected)) {
                            json(response,409,"{\"code\":\"ACCOUNT_CHANGED\",\"error\":\"登录账户已变化，请重新打开页面。\"}");
                            return;
                        }
                        if ("POST".equals(request.getMethod()) && (path.equals("/api/v1/documents") ||
                                path.matches("/api/v1/documents/[^/]+/reader/(ask|explain|threads/[^/]+/title)"))
                                && !db.queryForObject("SELECT email_verified_at IS NOT NULL FROM users WHERE id=?",Boolean.class,ticket.userId)) {
                            json(response,403,"{\"code\":\"EMAIL_REQUIRED\",\"error\":\"请先在账户与安全中验证邮箱，再上传或使用阅读助手。\"}");
                            return;
                        }
                    }
                    chain.doFilter(request,response);
                    if (auth!=null && auth.getPrincipal() instanceof SessionAccess.Identity identity &&
                            ((path.startsWith("/api/v1/documents/") && response.getStatus()==404) ||
                            ((path.startsWith("/api/v1/admin") || path.startsWith("/api/admin") || path.startsWith("/admin"))
                               && !(path.equals("/api/v1/admin/action") && request.getMethod().equals("POST")) && response.getStatus()>=400))) {
                        String receipt=java.util.UUID.randomUUID().toString();
                        try {
                            int recorded=db.update("""
                                INSERT INTO admin_audit(receipt,actor,authority,action_name,reason,outcome,transition)
                                SELECT ?,u.id,COALESCE(a.authority,'reader'),'resource','access','denied',''
                                FROM users u LEFT JOIN admin_seats a ON a.user_id=u.id AND a.accepted_at IS NOT NULL
                                  AND (a.valid_until IS NULL OR a.valid_until>NOW(6))
                                WHERE u.id=? AND (a.user_id IS NOT NULL OR ?)
                                """,receipt,identity.getUsername(),!path.startsWith("/api/v1/documents/"));
                            if (recorded!=0) alerts.resource(receipt,identity.getUsername(),false);
                        } catch (org.springframework.dao.DataAccessException unavailable) {
                            alerts.resource(receipt,identity.getUsername(),true);
                        }
                    }
                    return;
                }
                if (!Boolean.TRUE.equals(request.getAttribute(RequestBoundary.DIRECT_TOOL))) {
                    json(response,403,"{\"code\":\"REQUEST_ORIGIN\"}");return;
                }
                if (!internal.allows(request)) {
                    json(response,401,"{\"error\":\"内部工具认证失败。\"}");return;
                }
                chain.doFilter(request,response);
            }
        };
        return http.addFilterBefore(entryGate,org.springframework.security.web.csrf.CsrfFilter.class)
                .addFilterAfter(identityGate,org.springframework.security.web.csrf.CsrfFilter.class)
                .csrf(csrf -> csrf.ignoringRequestMatchers(RequestBoundary.TOOLS))
                .authorizeHttpRequests(auth -> auth
                        .requestMatchers(org.springframework.http.HttpMethod.POST,"/api/v1/admin/action").authenticated()
                        .requestMatchers(org.springframework.http.HttpMethod.GET,"/api/v1/admin/membership").authenticated()
                        .requestMatchers("/admin", "/admin/**", "/api/admin/**", "/api/v1/admin/**").denyAll()
                        .requestMatchers(RequestBoundary.TOOLS).permitAll()
                        .requestMatchers(org.springframework.http.HttpMethod.GET,
                                RequestBoundary.CONSOLE_JS,RequestBoundary.CONSOLE_CSS).permitAll()
                        .requestMatchers("/", "/index.html", "/home-preview.html", "/assets/**", "/react-build/library.js", "/typography.css", "/reader-controls.css", "/reader-controls.js", "/fonts/outfit-latin.woff2",
                                "/api/v1/auth/csrf", "/api/v1/auth/register", "/api/v1/auth/forgot", "/api/v1/auth/reset",
                                "/api/v1/auth/invite", "/api/v1/auth/code", "/api/v1/auth/prove", "/api/v1/auth/cancel-deletion", "/error").permitAll()
                        .anyRequest().authenticated())
                .requestCache(cache -> cache.requestCache(new NullRequestCache()))
                .formLogin(login -> login.loginProcessingUrl("/api/v1/auth/login").usernameParameter("email")
                        .successHandler((request, response, authentication) -> {
                            var identity = (SessionAccess.Identity) authentication.getPrincipal();
                            String email=AccountService.normalizeEmail(request.getParameter("email"));
                            String uid=identity.getUsername();
                            boolean isAdmin = RequestBoundary.privateEntry(request);
                            if (isAdmin) {
                                // Spring has rotated the id and saved authentication. Fail closed on any seat lookup failure.
                                var session = request.getSession();
                                boolean opened = false;
                                try {
                                    opened = access.openAdminLogin(identity, session.getId());
                                } finally {
                                    if (!opened) {
                                        SecurityContextHolder.clearContext();
                                        session.invalidate();
                                    }
                                }
                                if (!opened) {
                                    json(response,401,"{\"error\":\"邮箱或密码不正确。\"}");
                                    return;
                                }
                            }
                            String scope = isAdmin ? "admin:" : "";
                            limits.clear(scope+"login:"+email);
                            limits.clear(scope+"extended:"+email);
                            if (!isAdmin && !db.queryForObject("SELECT account_state='active' AND security_version=? FROM users WHERE id=?",Boolean.class,identity.version,uid)) {
                                var due=deletion.deadline(uid);
                                SecurityContextHolder.clearContext();
                                request.getSession().invalidate();
                                var restrictions=db.queryForList("""
                                    SELECT a.receipt,a.reason FROM users u JOIN admin_audit a ON a.target=u.id
                                    WHERE u.id=? AND u.security_version=? AND u.account_state IN ('frozen','disabled')
                                      AND a.outcome='ok' AND a.action_name=IF(u.account_state='frozen','freeze','disable')
                                    ORDER BY a.seq DESC LIMIT 1
                                    """,uid,identity.version);
                                if (!restrictions.isEmpty()) {
                                    var event=restrictions.getFirst();
                                    json(response,401,mapper.writeValueAsString(java.util.Map.of("code","RESTRICTED","error",
                                            "账户受限 · "+AdminOperations.reason((String)event.get("reason"))+" · 处理编号 "+event.get("receipt")+" · "+appeal)));
                                } else if (due==null) json(response,401,"{\"error\":\"邮箱或密码不正确。\"}");
                                else json(response,409,"{\"code\":\"DELETING\",\"dueAt\":\""+due+"\"}");
                                return;
                            }
                            boolean remember=!isAdmin && !"false".equals(request.getParameter("remember"));
                            RequestBoundary.bindSession(request);
                            request.setAttribute("rememberLogin",remember);
                            request.getSession().setAttribute("rememberLogin",remember);
                            request.getSession().setAttribute("securityVersion", identity.version);
                            String agent = request.getHeader("User-Agent");
                            String device=(isAdmin ? "管理入口 · " : "")+device(agent);
                            request.getSession().setAttribute("deviceName",device);
                            mail.event(uid,"新登录 · "+device,true);
                            json(response, 200, "{\"ok\":true}");
                        })
                        .failureHandler((request, response, error) -> json(response, 401, "{\"error\":\"邮箱或密码不正确。\"}")))
                .logout(logout -> logout.logoutUrl("/api/v1/auth/logout")
                        .addLogoutHandler((request,response,auth)-> {
                            if (auth!=null && auth.getPrincipal() instanceof SessionAccess.Identity identity) {
                                if (RequestBoundary.privateEntry(request))
                                    access.closeAdminLogin(SessionAccess.ticket(request));
                                mail.event(identity.getUsername(),"退出当前登录",false);
                            }
                        })
                        .logoutSuccessHandler((request, response, auth) -> json(response, 200, "{\"ok\":true}")))
                .exceptionHandling(errors -> errors
                        .authenticationEntryPoint((request, response, error) -> {
                            if (request.getRequestURI().startsWith("/read/")) {
                                String next = request.getRequestURI() + (request.getQueryString() == null ? "" : "?" + request.getQueryString());
                                response.setStatus(302);
                                response.setHeader("Location","/?returnTo=" + java.net.URLEncoder.encode(next, java.nio.charset.StandardCharsets.UTF_8));
                            } else if (request.getRequestURI().equals("/library.html")) {
                                response.setStatus(302);
                                response.setHeader("Location","/?returnTo=%2Flibrary.html");
                            } else json(response, 401, "{\"error\":\"请先登录。\"}");
                        })
                        .accessDeniedHandler((request, response, error) -> json(response, 403,
                                error instanceof org.springframework.security.web.csrf.CsrfException
                                    ? "{\"code\":\"CSRF\",\"error\":\"请求验证已过期，请刷新页面后重试。\"}"
                                    : "{\"code\":\"FORBIDDEN\",\"error\":\"无权执行此操作。\"}")))
                .headers(headers -> headers.contentSecurityPolicy(policy -> policy.policyDirectives(
                        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; font-src 'self' blob: data:; img-src 'self' blob: data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; connect-src 'self'")))
                .build();
    }
}
