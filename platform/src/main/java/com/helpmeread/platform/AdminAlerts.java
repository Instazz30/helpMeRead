package com.helpmeread.platform;

import com.helpmeread.platform.AdminController.Command;
import com.helpmeread.platform.AdminPermissions.Access;
import com.helpmeread.platform.AdminPermissions.Action;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Instant;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import tools.jackson.databind.ObjectMapper;

/** Only server-selected fields. Never pass a request, exception text or credential to either sink. */
@Service
class AdminAlerts {
    private static final org.slf4j.Logger log=org.slf4j.LoggerFactory.getLogger(AdminAlerts.class);
    private final String directory;
    private final ObjectMapper json;
    private final AccountLimits limits;

    AdminAlerts(@Value("${READER_ADMIN_ALERT_DIR:}") String directory,ObjectMapper json,AccountLimits limits) {
        this.directory=directory; this.json=json; this.limits=limits;
    }

    private record Event(String time,String event,String receipt,String actor,String authority,String action,
                         String target,String reason,String outcome,String transition) {}

    void completed(Command c) {
        if (c.auditFailed) {
            log.error("Emergency management restriction, reconcile {} {} {} {}",c.receipt,c.actor,c.action,c.target);
            emit(c,"audit_unavailable","committed");
        } else if (c.action.access==Access.WRITE || c.action==Action.recover || c.action==Action.accept) {
            emit(c,"high_risk","committed");
        }
    }

    void rejected(Command c,String outcome) {
        if (c.auditFailed) {
            emit(c,"audit_unavailable",outcome);
        } else if (!"denied".equals(outcome)) {
            emit(c,"operation_unavailable",outcome);
        } else if ("ADMIN_REQUEST_CONFLICT".equals(c.transition)) {
            emit(c,"request_conflict",outcome);
        } else if (c.action!=null && (c.action.access==Access.CREDENTIALS || c.action.access==Access.WRITE)) {
            String kind=threshold(c.action.access.name(),c.actor);
            if (kind!=null) emit(c,kind,"denied");
        }
    }

    private String threshold(String group,String actor) {
        try {
            return limits.alertThreshold(group,actor)?"repeated_denial":null;
        } catch (RuntimeException unavailable) {
            return "counter_unavailable";
        }
    }

    void resource(String receipt,String actor,boolean auditFailed) {
        String kind=auditFailed?"audit_unavailable":threshold("resource",actor);
        if (kind==null) return;
        publish(new Event(Instant.now().toString(),kind,receipt,actor,"unknown","resource",null,"access","denied",""));
    }

    private void emit(Command c,String kind,String outcome) {
        publish(new Event(Instant.now().toString(),kind,c.receipt,c.actor,c.role,
                c.action==null?"unknown":c.action.name(),c.target,c.reason,outcome,c.transition));
    }

    private void publish(Event event) {
        String line;
        try {
            line=json.writeValueAsString(event);
        } catch (RuntimeException unavailable) {
            log.error("ADMIN_ALERT_ENCODING_FAILED {}",event);
            return;
        }
        if ("high_risk".equals(event.event)) log.info("ADMIN_ALERT {}",line);
        else log.error("ADMIN_ALERT {}",line);
        if (directory.isBlank()) return;
        try {
            var dir=Path.of(directory);
            if (!dir.isAbsolute() || !Files.isDirectory(dir,LinkOption.NOFOLLOW_LINKS) ||
                    !Files.getPosixFilePermissions(dir,LinkOption.NOFOLLOW_LINKS)
                            .equals(PosixFilePermissions.fromString("rwx------")))
                throw new IOException();
            var temp=Files.createTempFile(dir,".admin-",".tmp",
                    PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
            try {
                Files.writeString(temp,line+"\n",StandardOpenOption.WRITE,StandardOpenOption.SYNC);
                Files.move(temp,dir.resolve(event.receipt+".json"),StandardCopyOption.ATOMIC_MOVE);
            } finally {
                Files.deleteIfExists(temp);
            }
        } catch (IOException | RuntimeException unavailable) {
            log.error("ADMIN_ALERT_SINK_FAILED {}",line);
        }
    }
}
