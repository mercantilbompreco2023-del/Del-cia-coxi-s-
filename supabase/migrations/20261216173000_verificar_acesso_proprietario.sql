-- Delícia Coxi's: validação centralizada do acesso do proprietário.
-- O aplicativo nunca deve confiar apenas em login/senha armazenados localmente.
-- Esta RPC não expõe a tabela user_roles; apenas informa se a sessão atual
-- possui a role admin usada pelas políticas e funções do painel.
BEGIN;

CREATE OR REPLACE FUNCTION public.verificar_acesso_proprietario()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT auth.uid() IS NOT NULL
     AND public.has_role(auth.uid(), 'admin'::public.app_role);
$$;

REVOKE ALL ON FUNCTION public.verificar_acesso_proprietario() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verificar_acesso_proprietario() TO authenticated;

COMMIT;
