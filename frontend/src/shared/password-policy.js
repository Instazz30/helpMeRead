export const passwordHint = "新密码须为 8～14 位，仅限英文字母和数字，且两者都要有。";

export function checkNewPassword(value) {
  if (value.length < 8 || value.length > 14 || /[^a-zA-Z0-9]/.test(value)
      || !/[a-zA-Z]/.test(value) || !/[0-9]/.test(value)) throw Error(passwordHint);
}

// Avoid silently accepting just the first 14 characters of a pasted password.
export function newPasswordProps(setError) {
  return {
    minLength: 8, maxLength: 14,
    onPaste(event) {
      const input = event.currentTarget;
      const remaining = input.value.length - (input.selectionEnd - input.selectionStart);
      if (remaining + event.clipboardData.getData("text/plain").length > 14) {
        event.preventDefault();
        setError(passwordHint);
      }
    },
  };
}
