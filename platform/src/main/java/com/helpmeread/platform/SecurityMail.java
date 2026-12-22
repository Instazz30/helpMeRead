package com.helpmeread.platform;

import jakarta.mail.Message;
import jakarta.mail.Session;
import jakarta.mail.Transport;
import jakarta.mail.internet.InternetAddress;
import jakarta.mail.internet.MimeMessage;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Map;
import java.util.Properties;
import java.util.UUID;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.core.env.Environment;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;
import static java.nio.charset.StandardCharsets.UTF_8;

@Service
public class SecurityMail {
    private final JdbcTemplate db;
    private final TransactionTemplate tx;
    private final Environment env;
    private final SecretKeySpec key;
    private final String origin;
    private final Path directory;
    private static final org.slf4j.Logger log = org.slf4j.LoggerFactory.getLogger(SecurityMail.class);

    SecurityMail(JdbcTemplate db, TransactionTemplate tx, Environment env) throws Exception {
        this.db = db;
        this.tx = tx;
        this.env = env;
        String secret = env.getRequiredProperty("READER_SECURITY_KEY");
        if (!secret.matches("[0-9a-fA-F]{64}")) throw new IllegalArgumentException("READER_SECURITY_KEY must be 32 random bytes in hex");
        key = new SecretKeySpec(HexFormat.of().parseHex(secret), "HmacSHA256");
        origin = env.getProperty("READER_PUBLIC_URL", "http://127.0.0.1:8080");
        URI url = URI.create(origin);
        if (url.getHost()==null || url.getUserInfo()!=null || !url.getPath().isEmpty()
                || url.getQuery()!=null || url.getFragment()!=null) throw new IllegalArgumentException("Invalid READER_PUBLIC_URL");
        String pickup = env.getProperty("READER_MAIL_DIR");
        if (pickup != null) {
            if (!"127.0.0.1".equals(env.getProperty("server.address")) || !"127.0.0.1".equals(url.getHost())
                    || env.containsProperty("READER_SMTP_HOST")) throw new IllegalArgumentException("Local mail requires loopback only");
            directory = Files.createDirectories(Path.of(pickup), PosixFilePermissions.asFileAttribute(
                    PosixFilePermissions.fromString("rwx------")));
            Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwx------"));
        } else {
            directory = null;
            if (!"https".equals(url.getScheme()) || !env.getProperty("reader.secure-cookie",Boolean.class,false))
                throw new IllegalArgumentException("SMTP requires HTTPS and secure cookies");
            for (String name : new String[]{"HOST","USER","PASSWORD","FROM"}) env.getRequiredProperty("READER_SMTP_"+name);
        }
    }

    // Domain separation keeps mail, invitation proofs and rate-limit keys independent.
    String sign(String kind, String id) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(key);
            return HexFormat.of().formatHex(mac.doFinal((kind + "\n" + id).getBytes(UTF_8)));
        } catch (java.security.GeneralSecurityException error) { throw new IllegalStateException(error); }
    }

    String token(String kind, String id) { return id + "." + sign(kind,id); }
    String tokenId(String kind, String token) {
        if (token == null || !token.matches("[0-9a-f-]{36}\\.[0-9a-f]{64}")) return null;
        String id = token.substring(0,36);
        return equal(token(kind,id),token) ? id : null;
    }
    static boolean equal(String expected, String provided) {
        return provided!=null && MessageDigest.isEqual(expected.getBytes(UTF_8),provided.getBytes(UTF_8));
    }
    String code(String kind, String id) {
        long value = Long.parseLong(sign("code/"+kind,id).substring(0,14),16);
        return String.format(java.util.Locale.ROOT,"%06d",value % 1000000);
    }

    String queue(String kind, String email, String uid, Long version, String invite, String detail, int minutes) {
        String id = UUID.randomUUID().toString();
        db.update("""
            INSERT INTO account_mail(id,kind,email,user_id,version,invitation,detail,expires_at)
            VALUES(?,?,?,?,?,?,?,TIMESTAMPADD(MINUTE,?,NOW(6)))
            """,id,kind,email,uid,version,invite,detail,minutes);
        return id;
    }

    void event(String uid, String detail, boolean notify) {
        db.update("INSERT INTO account_events(user_id,detail) VALUES (?,?)",uid,detail);
        if (notify) db.query("SELECT email FROM users WHERE id=? AND email_verified_at IS NOT NULL",
                (org.springframework.jdbc.core.RowCallbackHandler) rs -> {
                    queue("notice",rs.getString(1),uid,null,null,detail,1440);
                }, uid);
    }

    // Claim briefly, then send outside a transaction. Retries reuse the exact same link.
    @Scheduled(fixedDelay=750)
    public void dispatch() {
        for (int i=0;i<12;i++) {
            var row = tx.execute(status -> {
                var rows = db.queryForList("""
                    SELECT * FROM account_mail FORCE INDEX(outgoing) WHERE state='open' AND delivered_at IS NULL
                    AND retry_at<=NOW(6) AND expires_at>NOW(6) ORDER BY retry_at LIMIT 1 FOR UPDATE SKIP LOCKED
                    """);
                if (rows.isEmpty()) return null;
                var job = rows.getFirst();
                db.update("UPDATE account_mail SET retry_at=TIMESTAMPADD(SECOND,LEAST(3600,60*POW(2,LEAST(retries,6))),NOW(6)),retries=retries+1 WHERE id=?",job.get("id"));
                return job;
            });
            if (row==null) return;
            try {
                deliver(row);
                db.update("UPDATE account_mail SET delivered_at=NOW(6) WHERE id=?",row.get("id"));
            } catch (Exception ex) {
                log.warn("Account mail pending retry, kind={}, failure={}",row.get("kind"),ex.getClass().getSimpleName());
            }
        }
    }

    private void deliver(Map<String,Object> row) throws Exception {
        String kind=(String)row.get("kind"), id=(String)row.get("id"), email=(String)row.get("email");
        String body=switch(kind) {
            case "invite" -> "你收到了 helpMeRead 内测邀请。请在 7 天内打开链接，验证邮箱后创建账户。\n"+origin+"/#invite="+token(kind,id);
            case "reset" -> "请在 15 分钟内打开链接，设置新密码。仅打开链接不会改动密码。\n"+origin+"/#reset="+token(kind,id);
            case "join","verify" -> (kind.equals("verify") ? "验证登录邮箱" :
                    row.get("invitation")==null ? "注册读者账户" : "接受邀请")
                    +"的验证码为 "+code(kind,id)+"，10 分钟内有效。请勿转发。";
            case "notice" -> row.get("detail")+"\n"+row.get("created_at")+" UTC\n这不是我？请进入账户与安全，修改密码并核对登录设备。\n"+origin+"/#security";
            default -> throw new IllegalStateException();
        };
        body+="\n\n若未发起此请求，请勿分享验证码或链接。";
        if (directory!=null) {
            Path file=Files.createTempFile(directory,"delivery-",".tmp");
            Files.writeString(file,email+"\n"+kind+"\n"+body);
            Files.move(file,directory.resolve(id+".txt"),java.nio.file.StandardCopyOption.REPLACE_EXISTING);
            return;
        }
        Properties props = new Properties();
        for (String option : new String[]{"auth","starttls.enable","starttls.required","ssl.checkserveridentity"})
            props.put("mail.smtp."+option,"true");
        for (String option : new String[]{"connectiontimeout","timeout","writetimeout"})
            props.put("mail.smtp."+option,"8000");
        props.put("mail.smtp.host",env.getRequiredProperty("READER_SMTP_HOST"));
        props.put("mail.smtp.port",env.getProperty("READER_SMTP_PORT","587"));
        var message=new MimeMessage(Session.getInstance(props));
        message.setFrom(new InternetAddress(env.getRequiredProperty("READER_SMTP_FROM"),true));
        message.setRecipient(Message.RecipientType.TO,new InternetAddress(email,true));
        message.setSubject("helpMeRead · 账户安全","UTF-8");
        message.setText(body,"UTF-8");
        Transport.send(message,env.getRequiredProperty("READER_SMTP_USER"),env.getRequiredProperty("READER_SMTP_PASSWORD"));
    }
}
