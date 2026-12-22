package com.helpmeread.platform;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.Principal;
import java.util.HexFormat;
import java.util.Map;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.session.Session;
import org.springframework.session.FindByIndexNameSessionRepository;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api/v1")
public class AccountController {
    private final String contact;
    private final String operatorName;
    private final AccountService accounts;
    private final SessionAccess access;
    private final AdminController admin;
    private final AccountQuota quota;
    private final AccountRecovery recovery;
    private final AccountDeletion deletion;
    private final org.springframework.jdbc.core.JdbcTemplate db;
    private final FindByIndexNameSessionRepository<? extends Session> sessions;

    public AccountController(SessionAccess access,AdminController admin,AccountQuota quota, AccountService accounts, AccountRecovery recovery, AccountDeletion deletion,
                             org.springframework.jdbc.core.JdbcTemplate db,
                             FindByIndexNameSessionRepository<? extends Session> sessions,
                             @Value("${READER_APPEAL_CONTACT:}") String contact,
                             @Value("${READER_OPERATOR_NAME:}") String operatorName) {
        this.contact = contact;
        this.operatorName = operatorName;
        this.access=access;
        this.admin=admin; this.quota=quota; this.accounts=accounts;
        this.recovery=recovery;
        this.deletion=deletion;
        this.db=db;
        this.sessions=sessions;
    }

    public record Registration(@NotBlank String token,@NotBlank String proof,@NotBlank @Size(max=128) String password,
                               @NotBlank @Size(max=60) String displayName) {}
    public record Confirmation(@NotBlank @Size(max=128) String password) {}
    public record Invitation(@NotBlank @Size(max=128) String token) {}
    public record CodeRequest(@Size(max=128) String token, @Email @Size(max=254) String email) {}
    public record Proof(@NotBlank String token,@NotBlank String id,@NotBlank String code) {}
    public record Address(@NotBlank @Email @Size(max=254) String email) {}
    public record Verify(@NotBlank @Email @Size(max=254) String email,@NotBlank @Size(max=128) String password) {}
    public record Finish(@NotBlank String id,@NotBlank String code,@NotBlank @Size(max=128) String password) {}
    public record Reset(String code,@NotBlank String token,@NotBlank @Size(max=128) String password) {}
    public record Change(String code,@NotBlank @Size(max=128) String password,@NotBlank @Size(max=128) String next) {}

    @GetMapping("/auth/csrf")
    Map<String, Object> csrf(CsrfToken token, Principal principal, HttpServletRequest request) {
        String value = token.getToken();
        RequestBoundary.bindSession(request);
        if (principal != null) return Map.of("token", value, "headerName", token.getHeaderName(),
                "accountId", principal.getName());
        if (!RequestBoundary.privateEntry(request))
            return Map.of("token",value,"headerName",token.getHeaderName(),"selfSignup",recovery.selfSignupEnabled(),
                    "contact",contact,"operatorName",operatorName);
        return Map.of("token", value, "headerName", token.getHeaderName());
    }

    @PostMapping("/auth/invite")
    Object invitation(@Valid @RequestBody Invitation input) {
        return Map.of("email",recovery.invite(input.token,false));
    }

    @PostMapping("/auth/code")
    Object code(@Valid @RequestBody CodeRequest input, HttpServletRequest request) {
        if (input.email!=null && input.token==null)
            return recovery.signup(AccountService.normalizeEmail(input.email),request.getRemoteAddr());
        if (input.email!=null || input.token==null || input.token.isBlank())
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"请检查注册信息。");
        return Map.of("id",recovery.invite(input.token,true));
    }

    private static ResponseStatusException wrong() {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST,"验证码不正确，最多可尝试 5 次。");
    }

    @PostMapping("/auth/prove")
    Object prove(@Valid @RequestBody Proof input) {
        var proof=recovery.prove(input.token,input.id,input.code);
        if (proof==null) throw wrong();
        return Map.of("proof",proof);
    }

    @PostMapping("/auth/register")
    @ResponseStatus(HttpStatus.CREATED)
    Object register(@Valid @RequestBody Registration input) {
        var email=recovery.register(input.token,input.proof,input.displayName,input.password);
        return Map.of("ok",true,"email",email);
    }

    @PostMapping("/auth/forgot")
    Object forgot(@Valid @RequestBody Address input) {
        recovery.forgot(AccountService.normalizeEmail(input.email));
        return Map.of("ok",true);
    }

    @PostMapping("/auth/reset")
    Object reset(@Valid @RequestBody Reset input) {
        recovery.reset(input.token,input.password,input.code);
        return Map.of("ok",true);
    }

    @PostMapping("/auth/cancel-deletion")
    Object cancel(@Valid @RequestBody Verify input) {
        deletion.cancel(AccountService.normalizeEmail(input.email),input.password);
        return Map.of("ok",true);
    }

    @GetMapping("/me")
    Map<String,Object> me(Principal principal) {
        return accounts.account(principal.getName());
    }

    @GetMapping("/me/security")
    Object history(Principal principal,HttpServletRequest request) {
        String uid=principal.getName();
        var events=db.query("""
            SELECT detail,occurred_at FROM account_events WHERE user_id=? AND occurred_at>=NOW(6)-INTERVAL 30 DAY
            ORDER BY id DESC
            """,(rs,n)->Map.of("detail",rs.getString(1),"at",rs.getTimestamp(2).toInstant()),uid);
        // Changing a personal password still requires the enrolled factor on the reader site.
        boolean passwordRequiresCode = db.queryForObject("""
            SELECT EXISTS(SELECT 1 FROM admin_seats WHERE user_id=? AND accepted_at IS NOT NULL
                AND (valid_until IS NULL OR valid_until>NOW(6)) AND setup_device IS NULL AND factor IS NOT NULL)
            """,Boolean.class,uid);
        return Map.of("events",events,"usage",quota.usage(uid),"passwordRequiresCode",passwordRequiresCode,"management",
                RequestBoundary.managementAllowed(request) ? admin.membership(SessionAccess.ticket(request)) : Map.of());
    }

    @GetMapping("/admin/membership")
    Object membership(HttpServletRequest request) {
        if (!RequestBoundary.managementAllowed(request)) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        return admin.membership(SessionAccess.ticket(request));
    }

    @PostMapping("/me/email/code")
    Object verifyStart(HttpServletRequest request,@Valid @RequestBody Verify input) {
        if (!input.email.chars().allMatch(c->c<128)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"请检查邮箱格式。");
        return Map.of("id",recovery.verifyStart(SessionAccess.ticket(request),AccountService.normalizeEmail(input.email),input.password));
    }

    @PostMapping("/me/email/confirm")
    Object verify(HttpServletRequest request,@Valid @RequestBody Finish input) {
        if (!recovery.verify(SessionAccess.ticket(request),input.id,input.code,input.password)) throw wrong();
        logout(request);
        return Map.of("ok",true);
    }

    private static void logout(HttpServletRequest request) {
        org.springframework.security.core.context.SecurityContextHolder.clearContext();
        request.getSession().invalidate();
    }

    @PostMapping("/me/password")
    Object change(HttpServletRequest request,@Valid @RequestBody Change input) {
        var ticket=SessionAccess.ticket(request);
        var remember=request.getSession().getAttribute("rememberLogin");
        recovery.change(ticket,input.password,input.next,input.code);
        logout(request);
        // Only the session created by this change is trusted, at precisely the next version.
        var principal=new SessionAccess.Identity(ticket.userId,"",ticket.version+1);
        var auth=org.springframework.security.authentication.UsernamePasswordAuthenticationToken.authenticated(
                principal,null,principal.getAuthorities());
        var context=org.springframework.security.core.context.SecurityContextHolder.createEmptyContext();
        context.setAuthentication(auth);
        org.springframework.security.core.context.SecurityContextHolder.setContext(context);
        request.setAttribute("rememberLogin",remember);
        var session=request.getSession(true);
        RequestBoundary.bindSession(request);
        session.setAttribute("rememberLogin",remember);
        session.setAttribute("securityVersion",principal.version);
        session.setAttribute("deviceName",SecurityConfiguration.device(request.getHeader("User-Agent")));
        session.setAttribute(org.springframework.security.web.context.HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY,context);
        return Map.of("ok",true);
    }

    @DeleteMapping("/me")
    Object deleteMe(HttpServletRequest request,@Valid @RequestBody Confirmation input) {
        var receipt=deletion.request(SessionAccess.ticket(request),input.password);
        logout(request);
        return receipt;
    }

    static String deviceId(String sessionId) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(sessionId.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }

    @GetMapping("/me/devices")
    Object devices(Principal principal, HttpServletRequest request) {
        String current = request.getSession().getId();
        return sessions.findByPrincipalName(principal.getName()).values().stream()
                .filter(session -> !session.isExpired() && session.getCreationTime().isAfter(java.time.Instant.now().minus(java.time.Duration.ofDays(30))) && Long.valueOf(SessionAccess.ticket(request).version)
                        .equals(session.getAttribute("securityVersion")))
                .filter(access::visibleDevice)
                .map(session -> Map.of(
                "id", deviceId(session.getId()), "current", current.equals(session.getId()),
                "name", session.getAttribute("deviceName") == null ? "未知设备" : session.getAttribute("deviceName"),
                "createdAt", session.getCreationTime(), "lastAccessedAt", session.getLastAccessedTime())).toList();
    }

    @DeleteMapping("/me/devices/{id}")
    Map<String, Boolean> revoke(@PathVariable String id, Principal principal, HttpServletRequest request,
                                @Valid @RequestBody Confirmation confirmation) {
        var current = request.getSession(false);
        var session = sessions.findByPrincipalName(principal.getName()).values().stream()
                .filter(candidate -> deviceId(candidate.getId()).equals(id)).findFirst();
        if (session.isEmpty()) {
            if (id.equals(current.getAttribute("lastRevokedDevice"))) return Map.of("ok", true);
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "设备会话不存在。");
        }
        if (current.getId().equals(session.get().getId()))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请使用退出当前登录。");
        accounts.confirmPassword(principal.getName(), confirmation.password());
        accounts.revokeDevice(SessionAccess.ticket(request), session.get().getId());
        current.setAttribute("lastRevokedDevice", id);
        return Map.of("ok", true);
    }

    @DeleteMapping("/me/devices")
    Map<String, Integer> revokeOthers(HttpServletRequest request, @Valid @RequestBody Confirmation confirmation) {
        var ticket = SessionAccess.ticket(request);
        accounts.confirmPassword(ticket.userId, confirmation.password());
        return Map.of("revoked", accounts.revokeOthers(ticket));
    }
}
