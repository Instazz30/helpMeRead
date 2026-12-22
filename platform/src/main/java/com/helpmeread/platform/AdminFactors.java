package com.helpmeread.platform;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.*;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@Service
class AdminFactors {
    private final JdbcTemplate db;
    private final AccountLimits limits;
    private final SecretKeySpec key;
    private final SecureRandom random=new SecureRandom();

    AdminFactors(JdbcTemplate db, AccountLimits limits,
                 @Value("${READER_ADMIN_KEY:}") String secret, @Value("${READER_SECURITY_KEY}") String signing) {
        this.db=db; this.limits=limits;
        if (!secret.isEmpty() && (!secret.matches("[0-9a-fA-F]{64}") || secret.equalsIgnoreCase(signing)))
            throw new IllegalArgumentException("Separate 32 byte management key required");
        key=secret.isEmpty()?null:new SecretKeySpec(HexFormat.of().parseHex(secret),"AES");
    }

    boolean configured() { return key!=null; }

    private byte[] crypt(String uid, byte[] input, boolean encrypt) {
        if (key==null) throw new ResponseStatusException(SERVICE_UNAVAILABLE,"未配置管理密钥。");
        try {
            byte[] nonce=new byte[12];
            if (encrypt) random.nextBytes(nonce);
            else System.arraycopy(input,0,nonce,0,12);
            var cipher=Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(encrypt?Cipher.ENCRYPT_MODE:Cipher.DECRYPT_MODE,key,new GCMParameterSpec(128,nonce));
            cipher.updateAAD(uid.getBytes(StandardCharsets.US_ASCII));
            if (!encrypt) return cipher.doFinal(input,12,input.length-12);
            return ByteBuffer.allocate(12+input.length+16).put(nonce).put(cipher.doFinal(input)).array();
        } catch (GeneralSecurityException error) {
            throw new ResponseStatusException(SERVICE_UNAVAILABLE,"无法读取验证器，请联系部署负责人。");
        }
    }

    private static String base32(byte[] bytes) {
        var out=new StringBuilder();
        int buffer=0, bits=0;
        for (byte b:bytes) {
            buffer=(buffer<<8)|(b&255);
            bits+=8;
            while (bits>=5) {
                bits-=5;
                out.append("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".charAt((buffer>>bits)&31));
            }
        }
        return out.toString();
    }

    private static String totp(byte[] secret, long step) {
        try {
            var mac=Mac.getInstance("HmacSHA1");
            mac.init(new SecretKeySpec(secret,"HmacSHA1"));
            var bytes=mac.doFinal(ByteBuffer.allocate(8).putLong(step).array());
            int value=ByteBuffer.wrap(bytes,bytes[19]&15,4).getInt()&0x7fffffff;
            return String.format(Locale.ROOT,"%06d",value%1000000);
        } catch (GeneralSecurityException e) { throw new IllegalStateException(e); }
    }

    static ResponseStatusException invalid() {
        return new ResponseStatusException(FORBIDDEN,"验证失败，请核对凭据或等待下一个动态码。");
    }

    void check(String uid, Map<String,Object> seat, String code) {
        limits.take("factor:"+uid,5,300);
        if (seat.get("factor")==null || code==null || !code.matches("[0-9]{6}")) throw invalid();
        byte[] secret=crypt(uid,(byte[])seat.get("factor"),false);
        long now=System.currentTimeMillis()/30000;
        for (long step=now+1;step>=now-1;step--) {
            if (step>(long)seat.get("last_step") && SecurityMail.equal(totp(secret,step),code)) {
                if (db.update("UPDATE admin_seats SET last_step=? WHERE user_id=? AND last_step<?",step,uid,step)!=1)
                    throw invalid();
                limits.clear("factor:"+uid);
                return;
            }
        }
        throw invalid();
    }

    void passwordChange(String uid,String code) {
        var rows=db.queryForList("""
            SELECT * FROM admin_seats WHERE user_id=? AND accepted_at IS NOT NULL
            AND (valid_until IS NULL OR valid_until>NOW(6)) FOR UPDATE
            """,uid);
        if (rows.isEmpty()) return;
        var seat=rows.getFirst();
        if (seat.get("setup_device")!=null || seat.get("factor")==null)
            throw new ResponseStatusException(FORBIDDEN,"请先完成管理验证器恢复。");
        check(uid,seat,code);
    }

    // The independent 128-bit random recovery code survives mail-signing key rotation.
    private static String digest(String uid,String code) {
        return AccountController.deviceId("recovery:"+uid+":"+code);
    }

    void backup(String uid, Map<String,Object> seat,String value) {
        limits.take("backup:"+uid,5,300);
        if (seat.get("backup_hash")==null || !SecurityMail.equal((String)seat.get("backup_hash"),digest(uid,value)))
            throw invalid();
        limits.clear("backup:"+uid);
    }

    Map<String,String> start(String uid,String device) {
        byte[] secret=new byte[20], backup=new byte[16];
        random.nextBytes(secret);
        random.nextBytes(backup);
        String recovery=HexFormat.of().formatHex(backup);
        db.update("""
            UPDATE admin_seats SET factor=?,backup_hash=?,last_step=-1,setup_device=?,
            setup_until=NOW(6)+INTERVAL 15 MINUTE,entered_at=NULL WHERE user_id=?
            """,crypt(uid,secret,true),digest(uid,recovery),device,uid);
        db.update("DELETE FROM admin_modes WHERE user_id=?",uid);
        return Map.of("secret",base32(secret),"backup",recovery);
    }
}
