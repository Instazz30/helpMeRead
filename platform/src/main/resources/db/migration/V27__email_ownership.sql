-- An out-of-band address edit must never transfer the previous recipient's proof.
CREATE TRIGGER reset_email_ownership BEFORE UPDATE ON users FOR EACH ROW
SET NEW.email_verified_at=IF(OLD.email_verified_at IS NOT NULL AND NEW.email<>OLD.email,
                             NULL,NEW.email_verified_at);

DELIMITER //
CREATE TRIGGER record_account_restriction AFTER UPDATE ON users FOR EACH ROW
BEGIN
  DECLARE description_text VARCHAR(400);
  IF NEW.account_state<>OLD.account_state AND
      (OLD.account_state IN ('disabled','frozen') OR NEW.account_state IN ('disabled','frozen')) THEN
    SET description_text=CASE NEW.account_state
      WHEN 'frozen' THEN '账户已冻结，所有登录已退出'
      WHEN 'disabled' THEN '账户已停用，所有登录已退出'
      WHEN 'deleting' THEN COALESCE(CONCAT('已解除限制，注销等待期继续。撤销截止时间为 ',
          (SELECT due_at FROM account_deletions WHERE user_id=NEW.id),' UTC'),'账户处于注销限制状态，请联系支持')
      ELSE '已解除账户限制，请重新登录' END;
    INSERT INTO account_events(user_id,detail) VALUES(NEW.id,description_text);
    IF NEW.email_verified_at IS NOT NULL THEN
      INSERT INTO account_mail(id,kind,email,user_id,detail,expires_at)
        VALUES(UUID(),'notice',NEW.email,NEW.id,description_text,NOW(6)+INTERVAL 1 DAY);
    END IF;
  END IF;
END//
DELIMITER ;
