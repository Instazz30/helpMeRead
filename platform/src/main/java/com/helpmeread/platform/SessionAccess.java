package com.helpmeread.platform;

import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Supplier;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.context.SecurityContext;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.session.FindByIndexNameSessionRepository;
import org.springframework.session.Session;
import org.springframework.session.web.http.DefaultCookieSerializer;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.web.server.ResponseStatusException;

/** Copy the identity at authentication time, never re-resolve an old login by email. */
@Service
public class SessionAccess {
    static final class Identity extends User {
        private static final long serialVersionUID = 1L;
        final long version;

        Identity(String id, String hash, long version) {
            super(id, hash, List.of(new SimpleGrantedAuthority("ROLE_USER")));
            this.version = version;
        }
    }

    // Server-side only. Do not serialize the session id into Agent requests or logs.
    final class Ticket {
        final String userId;
        final String sessionId;
        final long version;

        final boolean adminLogin;

        Ticket(Identity identity, String sessionId, boolean adminLogin) {
            this.adminLogin = adminLogin;
            this.userId = identity.getUsername();
            this.sessionId = sessionId;
            this.version = identity.version;
        }

        // Register inside the write transaction. A locking read at commit sees revocations
        // even when earlier queries have established a repeatable-read snapshot.
        String writer() {
            if (!TransactionSynchronizationManager.isActualTransactionActive()
                    || TransactionSynchronizationManager.isCurrentTransactionReadOnly())
                throw new IllegalStateException("Missing write transaction");
            TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                @Override public void beforeCommit(boolean readOnly) {
                    lockForCommit(Ticket.this);
                }
            });
            return userId;
        }
    }

    private final JdbcTemplate jdbc;

    private final FindByIndexNameSessionRepository<? extends Session> sessions;
    private final DefaultCookieSerializer cookies;

    public SessionAccess(JdbcTemplate jdbc, FindByIndexNameSessionRepository<? extends Session> sessions,
                         DefaultCookieSerializer cookies) {
        this.jdbc = jdbc;
        this.sessions = sessions;
        this.cookies = cookies;
    }

    Ticket issue(Identity identity, String sessionId, boolean adminLogin) {
        return new Ticket(identity, sessionId, adminLogin);
    }

    // Both password login and subsequent requests require the same current, verified seat.
    // Invited users can finish binding, but AdminController still requires MFA for actual work.
    private static final String ELIGIBLE = """
            u.account_state='active' AND u.email_verified_at IS NOT NULL
            AND (a.valid_until IS NULL OR a.valid_until>NOW(6))
            AND ((a.accepted_at IS NOT NULL AND a.deployment_hash IS NULL)
                OR (a.invite_until>NOW(6) AND a.invited_version=u.security_version))
            """;

    boolean openAdminLogin(Identity identity, String sessionId) {
        return jdbc.update("""
                INSERT INTO admin_logins(device,user_id,seat_id,opened,pending_until)
                SELECT ?,u.id,a.seat_id,NOW(6),NOW(6)+INTERVAL 15 MINUTE
                FROM users u JOIN admin_seats a ON a.user_id=u.id
                WHERE u.id=? AND u.security_version=? AND
                """ + ELIGIBLE, AccountController.deviceId(sessionId),identity.getUsername(),identity.version)==1;
    }

    @org.springframework.transaction.annotation.Transactional
    public void closeAdminLogin(Ticket ticket) {
        String device = AccountController.deviceId(ticket.sessionId);
        jdbc.update("DELETE FROM admin_logins WHERE device=? AND user_id=?",device,ticket.userId);
        jdbc.update("DELETE FROM admin_modes WHERE device=? AND user_id=?",device,ticket.userId);
    }

    // Polling a visible page must not turn a dormant browser into a permanently active session.
    boolean stillSignedIn(HttpServletRequest request) {
        var values = cookies.readCookieValues(request);
        if (values.size() != 1) return false;
        var session = sessions.findById(values.getFirst());
        if (session == null || !RequestBoundary.matchesSession(request,
                session.getAttribute(RequestBoundary.SESSION_ENTRY))) return false;
        SecurityContext context = session.getAttribute(HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY);
        if (context == null || context.getAuthentication() == null
                || !(context.getAuthentication().getPrincipal() instanceof Identity identity)
                || !identity.getUsername().equals(request.getHeader("X-Reader-Account"))) return false;
        return valid(issue(identity, session.getId(), RequestBoundary.privateEntry(request)), false);
    }

    // Other devices may still have a Spring row after their private login has been revoked.
    boolean visibleDevice(Session session) {
        if (session.getAttribute(RequestBoundary.SESSION_ENTRY)==null ||
                "PUBLIC".equals(session.getAttribute(RequestBoundary.SESSION_ENTRY))) return true;
        SecurityContext context = session.getAttribute(HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY);
        return context!=null && context.getAuthentication()!=null &&
                context.getAuthentication().getPrincipal() instanceof Identity identity &&
                valid(issue(identity, session.getId(), true),false);
    }

    static Ticket ticket(HttpServletRequest request) {
        var ticket = (Ticket) request.getAttribute(Ticket.class.getName());
        if (ticket == null) throw expired();
        return ticket;
    }

    static ResponseStatusException expired() {
        return new ResponseStatusException(HttpStatus.UNAUTHORIZED, "登录已失效，请重新登录。");
    }

    boolean valid(Ticket ticket, boolean lock) {
        if (ticket.adminLogin) {
            // Session reads (including CSRF and status polling) may update Spring's last-access time.
            // Only the D2 mode's business activity can extend the private idle deadline.
            return !jdbc.queryForList("""
                    SELECT 1 FROM users u JOIN SPRING_SESSION s ON s.PRINCIPAL_NAME=u.id
                    JOIN admin_seats a ON a.user_id=u.id
                    JOIN admin_logins l ON l.user_id=u.id AND l.seat_id=a.seat_id
                    LEFT JOIN admin_modes m ON m.device=l.device AND m.user_id=l.user_id
                    WHERE u.id=? AND u.security_version=? AND s.SESSION_ID=? AND s.EXPIRY_TIME>?
                      AND l.device=? AND l.opened>NOW(6)-INTERVAL 2 HOUR
                      AND (l.pending_until>NOW(6) OR (l.pending_until IS NULL
                        AND m.started>NOW(6)-INTERVAL 2 HOUR AND m.touched>NOW(6)-INTERVAL 15 MINUTE))
                      AND
                    """ + ELIGIBLE + (lock ? " FOR SHARE" : ""), Integer.class, ticket.userId,ticket.version,
                    ticket.sessionId,System.currentTimeMillis(),AccountController.deviceId(ticket.sessionId)).isEmpty();
        }
        return !jdbc.queryForList("""
                SELECT 1 FROM users u JOIN SPRING_SESSION s ON s.PRINCIPAL_NAME=u.id
                WHERE u.id=? AND u.account_state='active' AND u.security_version=?
                  AND s.SESSION_ID=? AND s.EXPIRY_TIME>? AND s.CREATION_TIME>?
                """ + (lock ? " FOR SHARE" : ""), Integer.class,
                ticket.userId, ticket.version, ticket.sessionId, System.currentTimeMillis(), System.currentTimeMillis()-2592000000L).isEmpty();
    }

    void require(Ticket ticket) {
        if (!valid(ticket, false)) throw expired();
    }

    // Hold the session and account until the transaction commits.
    void lockForCommit(Ticket ticket) {
        if (!valid(ticket, true)) throw expired();
    }

    // A silent upstream may be blocked between events. Cancel its HTTP request on revocation.
    <T> T during(Ticket ticket, Supplier<T> action) {
        require(ticket);
        var work = new FutureTask<T>(action::get);
        Thread.startVirtualThread(work);
        try {
            while (true) {
                try {
                    T result = work.get(1, TimeUnit.SECONDS);
                    require(ticket);
                    return result;
                } catch (TimeoutException waiting) {
                    require(ticket);
                }
            }
        } catch (InterruptedException stopped) {
            Thread.currentThread().interrupt();
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "问答已中止。");
        } catch (ExecutionException error) {
            if (error.getCause() instanceof RuntimeException failure) throw failure;
            throw new IllegalStateException(error.getCause());
        } finally {
            work.cancel(true);
        }
    }
}
