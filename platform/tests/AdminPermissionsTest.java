package com.helpmeread.platform;

import com.helpmeread.platform.AdminPermissions.Access;
import com.helpmeread.platform.AdminPermissions.Action;
import com.helpmeread.platform.AdminPermissions.Target;
import java.util.EnumSet;
import java.util.Set;
import static com.helpmeread.platform.AdminPermissions.Action.*;

/** Independent expectations for every command, runnable with the JDK alone. */
public class AdminPermissionsTest {
    private static void check(boolean ok, Action action, String rule) {
        if (!ok) throw new AssertionError(action + ": " + rule);
    }

    public static void main(String[] args) {
        var support = EnumSet.of(setup, accept, recover, enter, leave, leaveAll, status, result, lookup, forgot, task);
        var security = EnumSet.copyOf(support);
        security.addAll(Set.of(events, signout, freeze, unfreeze, disable, enable, openCase, updateCase, cases, audit));
        var supervisor = EnumSet.copyOf(security);
        supervisor.addAll(Set.of(grant, revoke, quota, policy, overview, invite, withdraw, invitation, retry));
        if (!supervisor.equals(EnumSet.allOf(Action.class))) throw new AssertionError("Unreviewed command");

        var reads = Set.of(status, result, lookup, task, events, cases, audit, overview, invitation);
        var credentials = Set.of(setup, accept, recover, enter);
        var emergency = Set.of(revoke, leave, leaveAll);
        for (Action a : Action.values()) {
            check(!a.allows("reader") && !a.allows("unknown") && !a.allows(null), a, "default deny");
            check(a.allows("support") == support.contains(a), a, "support");
            check(a.allows("security") == security.contains(a), a, "security");
            check(a.allows("super"), a, "super");
            Access expected = credentials.contains(a) ? Access.CREDENTIALS : (a == leave || a == leaveAll) ? Access.EXIT :
                    reads.contains(a) ? Access.READ : Access.WRITE;
            check(a.access == expected, a, "authentication");
            check(a.emergencyRestriction() == emergency.contains(a), a, "audit exception");
            check(a.allowedWhilePaused() == (reads.contains(a) || emergency.contains(a) || a == enter),
                    a, "writes paused");
            Target target = switch (a) {
                case setup, accept, recover, enter, leave, leaveAll, status, result -> Target.SELF;
                case lookup -> Target.LOOKUP;
                case forgot, events, signout, freeze, unfreeze, disable, enable, openCase, updateCase,
                     quota, grant -> Target.READER;
                case revoke -> Target.SEAT;
                case cases -> Target.CASES;
                case audit -> Target.AUDIT;
                case overview, policy -> Target.PLATFORM;
                case invite, invitation, withdraw -> Target.INVITATION;
                case task, retry -> Target.TASK;
            };
            check(a.target == target, a, "target");
            for (String role : Set.of("reader", "support", "security", "super")) {
                check(!a.allowsAccount(role, true, null) && !a.allowsAccount(role, true, role), a, "self");
                check(a.allowsAccount(role, false, null) ==
                        (a.allows(role) && (a == lookup || target == Target.READER)), a, "ordinary target");
                for (String seat : Set.of("support", "security", "super", "unknown")) {
                    boolean permitted = role.equals("super") && !seat.equals("unknown")
                            && (a == lookup || (a == revoke && !seat.equals("super")));
                    check(a.allowsAccount(role, false, seat) == permitted, a, role + " -> " + seat);
                }
            }
        }
        System.out.println("D2.1 passed: " + supervisor.size() + " commands, roles, targets and exceptions");
    }
}
