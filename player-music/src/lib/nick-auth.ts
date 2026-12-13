/**
 * Login fácil por nick.
 *
 * O Supabase Auth identifica contas por e-mail. Para o usuário só precisar
 * lembrar nick + senha, cada nick vira um e-mail interno determinístico.
 * Como o e-mail de autenticação é único no Supabase, o nick também fica
 * único (sem diferenciar maiúsculas/minúsculas).
 *
 * Esse endereço interno NÃO recebe mensagens: conta criada só com nick não
 * tem recuperação automática de senha. Quem quiser recuperação deve usar a
 * conta por e-mail real, mantida na tela de entrada.
 */
export const NICK_EMAIL_DOMAIN = "nick.playermusic.local";

const NICK_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{1,22}[a-z0-9])?$/;

export function normalizeNick(value: string): string {
  return value.trim().toLowerCase().replace(/^@+/, "");
}

export function validateNick(value: string): string | null {
  const nick = normalizeNick(value);
  if (nick.length < 3 || nick.length > 24) {
    return "Use um nick de 3 a 24 caracteres.";
  }
  if (!NICK_PATTERN.test(nick) || nick.includes("..")) {
    return "Use só letras sem acento, números, ponto, hífen ou underline. Comece e termine com letra ou número.";
  }
  return null;
}

export function nickToAuthEmail(value: string): string {
  return `${normalizeNick(value)}@${NICK_EMAIL_DOMAIN}`;
}

export function nickFromAuthEmail(email?: string | null): string | null {
  if (!email) return null;
  const suffix = `@${NICK_EMAIL_DOMAIN}`;
  return email.toLowerCase().endsWith(suffix) ? email.slice(0, -suffix.length) : null;
}
