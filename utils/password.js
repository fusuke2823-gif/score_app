// パスワードの条件（新規登録・パスワードの変更・管理者の再設定で共通）。今のパスワードはそのまま使える（ログインでは見ない）
//   8文字以上、英字と数字を両方入れる、ログインIDと同じにはしない。画面の案内は public/js/auth-flow.js と common.js の i18n
const PASSWORD_MIN = 8;
function passwordError(pw, loginId = null, label = 'パスワード') {
  if (typeof pw !== 'string' || pw.length < PASSWORD_MIN) return `${label}は${PASSWORD_MIN}文字以上で入力してください`;
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return `${label}は英字と数字を両方入れてください`;
  if (loginId && pw.toLowerCase() === String(loginId).toLowerCase()) return `${label}はログインIDと別のものにしてください`;
  return null;
}
module.exports = { PASSWORD_MIN, passwordError };
