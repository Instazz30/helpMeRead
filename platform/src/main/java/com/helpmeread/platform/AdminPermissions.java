package com.helpmeread.platform;

import java.util.Set;
import static com.helpmeread.platform.AdminPermissions.Access.*;
import static com.helpmeread.platform.AdminPermissions.Target.*;

/** Online commands only. Seat, session and target state are checked under lock by the caller. */
final class AdminPermissions {
    private AdminPermissions() {}

    private static final Set<String> STAFF = Set.of("support", "security", "super");
    private static final Set<String> SECURITY = Set.of("security", "super");
    private static final Set<String> SUPER = Set.of("super");

    enum Access { CREDENTIALS, EXIT, READ, WRITE }
    enum Target { SELF, LOOKUP, READER, SEAT, CASES, AUDIT, PLATFORM, INVITATION, TASK }

    // No default role or target. Every new command must declare all three dimensions.
    enum Action {
        setup(STAFF, SELF, CREDENTIALS),
        accept(STAFF, SELF, CREDENTIALS),
        recover(STAFF, SELF, CREDENTIALS),
        enter(STAFF, SELF, CREDENTIALS),
        leave(STAFF, SELF, EXIT),
        leaveAll(STAFF, SELF, EXIT),
        status(STAFF, SELF, READ),
        result(STAFF, SELF, READ),

        lookup(STAFF, LOOKUP, READ),
        forgot(STAFF, READER, WRITE),
        task(STAFF, TASK, READ),

        events(SECURITY, READER, READ),
        signout(SECURITY, READER, WRITE),
        freeze(SECURITY, READER, WRITE),
        unfreeze(SECURITY, READER, WRITE),
        disable(SECURITY, READER, WRITE),
        enable(SECURITY, READER, WRITE),
        openCase(SECURITY, READER, WRITE),
        updateCase(SECURITY, READER, WRITE),
        cases(SECURITY, CASES, READ),
        audit(SECURITY, AUDIT, READ),

        grant(SUPER, READER, WRITE),
        revoke(SUPER, SEAT, WRITE),
        quota(SUPER, READER, WRITE),
        policy(SUPER, PLATFORM, WRITE),
        overview(SUPER, PLATFORM, READ),
        invite(SUPER, INVITATION, WRITE),
        withdraw(SUPER, INVITATION, WRITE),
        invitation(SUPER, INVITATION, READ),
        retry(SUPER, TASK, WRITE);

        private final Set<String> roles;
        final Target target;
        final Access access;

        Action(Set<String> roles, Target target, Access access) {
            this.roles = roles;
            this.target = target;
            this.access = access;
        }

        boolean allows(String role) {
            return role != null && roles.contains(role);
        }

        boolean allowedWhilePaused() {
            return access == READ || this == enter || emergencyRestriction();
        }

        boolean emergencyRestriction() {
            return this == revoke || this == leave || this == leaveAll;
        }

        // A live invitation protects its recipient just like an accepted seat.
        boolean allowsAccount(String role, boolean self, String targetRole) {
            if (self || !allows(role)) return false;
            return switch (target) {
                case LOOKUP -> targetRole == null || ("super".equals(role) && STAFF.contains(targetRole));
                case READER -> targetRole == null;
                case SEAT -> "support".equals(targetRole) || "security".equals(targetRole);
                default -> false;
            };
        }
    }
}
