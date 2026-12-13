import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { supabase } from "@/integrations/supabase/client";
import { useSession } from "@/lib/auth";
import { nickFromAuthEmail, nickToAuthEmail, normalizeNick, validateNick } from "@/lib/nick-auth";

export const Route = createFileRoute("/auth")({
  head: () => ({
    meta: [
      { title: "Entrar — Player Music" },
      { name: "description", content: "Entre com nick e senha para usar conta, nuvem e playlist com IA no Player Music." },
    ],
  }),
  component: AuthPage,
});

function safeRedirect() {
  if (typeof window === "undefined") return "/";
  const value = new URLSearchParams(window.location.search).get("redirect") || "/";
  return value.startsWith("/") && !value.startsWith("//") ? value : "/";
}

function AuthPage() {
  const navigate = useNavigate();
  const { user, loading } = useSession();
  const [nick, setNick] = useState("");
  const [nickPassword, setNickPassword] = useState("");
  const [showNickPassword, setShowNickPassword] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  function validNickOrToast() {
    const problem = validateNick(nick);
    if (problem) toast.error(problem);
    return problem ? null : normalizeNick(nick);
  }

  async function signInWithNick(event: FormEvent) {
    event.preventDefault();
    const cleanNick = validNickOrToast();
    if (!cleanNick) return;
    setBusy(true);
    const { error } = await supabase.auth.signInWithPassword({
      email: nickToAuthEmail(cleanNick),
      password: nickPassword,
    });
    setBusy(false);
    if (error) toast.error("Nick ou senha não conferem.");
    else navigate({ to: safeRedirect() });
  }

  async function signUpWithNick() {
    const cleanNick = validNickOrToast();
    if (!cleanNick) return;
    if (nickPassword.length < 8) {
      toast.error("Crie uma senha com pelo menos 8 caracteres.");
      return;
    }
    setBusy(true);
    const { data, error } = await supabase.auth.signUp({
      email: nickToAuthEmail(cleanNick),
      password: nickPassword,
      options: { data: { nick: cleanNick, display_name: cleanNick } },
    });
    setBusy(false);
    if (error) {
      toast.error(/already|registered|exists/i.test(error.message)
        ? "Esse nick já existe. Escolha outro ou entre com sua senha."
        : "Não foi possível criar a conta. Confira o nick e a senha e tente de novo.");
      return;
    }
    if (data.session) {
      toast.success("Conta criada. Bem-vindo!");
      navigate({ to: safeRedirect() });
    } else {
      toast.success("Conta criada, mas o serviço pediu confirmação. Peça ao administrador para liberar contas por nick sem confirmação por e-mail.");
    }
  }

  async function sendLink(event: FormEvent) {
    event.preventDefault();
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail) return;
    setBusy(true);
    const redirect = safeRedirect();
    const { error } = await supabase.auth.signInWithOtp({
      email: cleanEmail,
      options: { emailRedirectTo: redirect === "/" ? window.location.origin : `${window.location.origin}${redirect}` },
    });
    setBusy(false);
    if (error) toast.error("Não foi possível enviar o link. Confira o e-mail e tente de novo.");
    else toast.success("Link enviado. Abra seu e-mail para entrar.");
  }

  async function signIn(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim().toLowerCase(), password });
    setBusy(false);
    if (error) toast.error("E-mail ou senha não conferem.");
    else navigate({ to: safeRedirect() });
  }

  async function signUp() {
    if (password.length < 8) {
      toast.error("Crie uma senha com pelo menos 8 caracteres.");
      return;
    }
    setBusy(true);
    const { error } = await supabase.auth.signUp({
      email: email.trim().toLowerCase(),
      password,
      options: { emailRedirectTo: window.location.origin },
    });
    setBusy(false);
    if (error) toast.error("Não foi possível criar a conta. Confira os dados e tente de novo.");
    else toast.success("Conta criada. Se pedir confirmação, abra o link enviado ao e-mail.");
  }

  async function resetPassword() {
    if (!email.trim()) {
      toast.error("Informe seu e-mail primeiro.");
      return;
    }
    setBusy(true);
    const { error } = await supabase.auth.resetPasswordForEmail(email.trim().toLowerCase(), {
      redirectTo: `${window.location.origin}/reset-password`,
    });
    setBusy(false);
    if (error) toast.error("Não foi possível enviar a recuperação.");
    else toast.success("Link de recuperação enviado ao e-mail.");
  }

  if (!loading && user) {
    const connectedNick = typeof user.user_metadata?.['nick'] === "string" ? user.user_metadata['nick'] : nickFromAuthEmail(user.email);
    return (
      <main className="mx-auto flex min-h-[100dvh] max-w-sm flex-col justify-center space-y-4 p-5 text-white">
        <h1 className="text-3xl font-bold">Conta conectada</h1>
        <p className="text-sm text-white/70">{connectedNick ? `@${connectedNick}` : user.email}</p>
        <Button onClick={() => navigate({ to: safeRedirect() })}>Continuar</Button>
        <Button variant="outline" onClick={() => void supabase.auth.signOut()}>Sair da conta</Button>
        <Link to="/" className="text-center text-sm underline">Voltar ao início</Link>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-[100dvh] max-w-sm flex-col justify-center space-y-5 p-5 text-white">
      <div>
        <h1 className="text-3xl font-bold">Entrar</h1>
        <p className="mt-2 text-sm text-white/70">Mais fácil: use só seu nick e senha. Conta é opcional para ouvir músicas locais.</p>
      </div>
      <form className="space-y-3 rounded-2xl border border-white/15 bg-white/[.04] p-4" onSubmit={signInWithNick}>
        <div className="space-y-1">
          <Label htmlFor="nick">Nick</Label>
          <Input id="nick" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} required minLength={3} maxLength={24} placeholder="Ex.: adevaldo36" value={nick} onChange={(e) => setNick(e.target.value)} />
          <p className="text-xs text-white/55">3 a 24 caracteres: letras sem acento, números, ponto, hífen ou underline.</p>
        </div>
        <div className="space-y-1">
          <Label htmlFor="nick-password">Senha</Label>
          <div className="flex gap-2">
            <Input id="nick-password" type={showNickPassword ? "text" : "password"} autoComplete="current-password" required minLength={8} value={nickPassword} onChange={(e) => setNickPassword(e.target.value)} />
            <Button type="button" variant="outline" onClick={() => setShowNickPassword((value) => !value)}>{showNickPassword ? "Ocultar" : "Mostrar"}</Button>
          </div>
        </div>
        <Button type="submit" className="w-full" disabled={busy || !nick.trim() || !nickPassword}>Entrar com nick</Button>
        <Button type="button" variant="secondary" className="w-full" disabled={busy || !nick.trim() || !nickPassword} onClick={() => void signUpWithNick()}>Criar conta com nick</Button>
        <p className="text-xs leading-relaxed text-white/55">Guarde bem a senha: conta só com nick não recebe link de recuperação. Se quiser recuperar pelo e-mail, crie a conta por e-mail abaixo.</p>
      </form>
      <details className="rounded-2xl border border-white/10 p-4">
        <summary className="cursor-pointer text-sm font-semibold">Já tenho conta por e-mail</summary>
        <form className="mt-4 space-y-3" onSubmit={sendLink}>
          <div className="space-y-1">
            <Label htmlFor="email">E-mail</Label>
            <Input id="email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
          <Button type="submit" variant="outline" className="w-full" disabled={busy}>Entrar sem senha</Button>
        </form>
        <form className="mt-4 space-y-3 border-t border-white/15 pt-4" onSubmit={signIn}>
          <div className="space-y-1">
            <Label htmlFor="password">Senha do e-mail</Label>
            <Input id="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          <Button type="submit" variant="secondary" className="w-full" disabled={busy || !password}>Entrar com e-mail e senha</Button>
          <div className="grid grid-cols-2 gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={() => void signUp()}>Criar por e-mail</Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => void resetPassword()}>Esqueci a senha</Button>
          </div>
        </form>
      </details>
      <Link to="/privacidade" className="text-center text-sm underline">Privacidade e termos</Link>
      <Link to="/" className="text-center text-sm text-white/70 underline">Continuar sem conta</Link>
    </main>
  );
}
