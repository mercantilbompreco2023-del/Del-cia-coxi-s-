-- Delícia Coxi's: pedidos delivery com validação de preço/estoque no servidor.
-- CORRIGIDO 2026-12-11 (Coxi's): horário certo = segunda a SÁBADO, 14h40–17h
-- (o pacote original trazia segunda a sexta, 14h30 — errado); Especial de 3
-- salgados cadastrado como produto combo 'Combo 3 salgados (Especial)'.
-- Aplicar SOMENTE no projeto Supabase delicia-coxis-loja após backup.
-- Esta migração não cria a integração Cloud API do WhatsApp; ela protege o canal do cardápio.

BEGIN;

-- Baré 1L: valor confirmado pelo proprietário e verificado no banco.
UPDATE public.produtos
SET preco = 7.00,
    controla_estoque = true,
    estoque = 10,
    disponivel = true,
    ativo = true
WHERE id = '9b9919af-c827-4585-b41d-63160fe4f7fd'::uuid;

-- Especial de 3 salgados: produto combo de verdade para a RPC automática
-- (o HTML recusava o Especial porque não havia produto no banco).
-- Nome começa com 'Combo 3 salgados' porque a RPC extrai a quantidade
-- com a regex '^Combo ([0-9]+) salgados'. Idempotente: rodar a migração
-- de novo não duplica o produto.
INSERT INTO public.produtos (id, nome, preco, preco_encomenda, ativo, disponivel, controla_estoque, estoque, is_combo, refrigerante_id)
SELECT '5d00d06c-f420-4357-82ad-17ed75d7c980'::uuid, 'Combo 3 salgados (Especial)', 21.00, NULL, true, true, false, 0, true, NULL
WHERE NOT EXISTS (SELECT 1 FROM public.produtos WHERE nome = 'Combo 3 salgados (Especial)');

-- Horário confirmado: segunda a sábado, 14h40–17h (America/Boa_Vista).
UPDATE public.delivery_funcionamento
SET dias = ARRAY[1,2,3,4,5,6]::smallint[], hora_abertura = '14:40', hora_fechamento = '17:00', updated_at = now()
WHERE id = 1;

-- Impede vender Baré/combos Baré quando o estoque real acabar.
CREATE OR REPLACE FUNCTION public.sincronizar_estoque_combos()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.refrigerante_id IS NULL THEN
    UPDATE public.produtos c
       SET estoque = NEW.estoque,
           disponivel = (NEW.disponivel AND NEW.ativo AND NEW.estoque > 0)
     WHERE c.refrigerante_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

-- Auditoria de alterações manuais do estoque de delivery.
CREATE TABLE IF NOT EXISTS public.estoque_delivery_movimentos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  produto_id uuid NOT NULL REFERENCES public.produtos(id) ON DELETE RESTRICT,
  usuario_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  quantidade_anterior integer NOT NULL,
  quantidade_nova integer NOT NULL,
  disponivel_anterior boolean NOT NULL,
  disponivel_nova boolean NOT NULL,
  motivo text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.estoque_delivery_movimentos ENABLE ROW LEVEL SECURITY;
CREATE POLICY "admin consulta auditoria estoque delivery"
  ON public.estoque_delivery_movimentos FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(),'admin'::public.app_role));
REVOKE ALL ON public.estoque_delivery_movimentos FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.estoque_delivery_movimentos TO authenticated;
GRANT ALL ON public.estoque_delivery_movimentos TO service_role;

CREATE OR REPLACE FUNCTION public.atualizar_estoque_delivery(
  p_produto_id uuid,
  p_quantidade integer,
  p_disponivel boolean,
  p_motivo text DEFAULT 'Ajuste manual pelo painel'
)
RETURNS TABLE(produto_id uuid, estoque integer, disponivel boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_prod public.produtos%ROWTYPE;
  v_disp boolean;
BEGIN
  IF auth.uid() IS NULL OR NOT public.has_role(auth.uid(),'admin'::public.app_role) THEN
    RAISE EXCEPTION 'Somente o administrador pode alterar o estoque do Delivery.';
  END IF;
  IF p_quantidade IS NULL OR p_quantidade < 0 OR p_quantidade > 10000 THEN
    RAISE EXCEPTION 'Quantidade de estoque inválida.';
  END IF;
  SELECT * INTO v_prod FROM public.produtos WHERE id=p_produto_id FOR UPDATE;
  IF NOT FOUND OR v_prod.is_combo OR v_prod.id NOT IN (
    '8118483f-8b5e-46ab-9bcd-03dbc4143f3e'::uuid,
    '92d67cca-b3f2-4262-b088-4fc2214e69e5'::uuid,
    '52516186-68cb-4b86-8a36-c7a52e2f5ef9'::uuid,
    'a54c0187-e5c6-473a-aec8-d3490d9fec07'::uuid,
    '736a8c5f-daf3-462e-96cb-ed1a34c3a97e'::uuid,
    '9b9919af-c827-4585-b41d-63160fe4f7fd'::uuid
  ) THEN
    RAISE EXCEPTION 'Produto não autorizado para ajuste de estoque do Delivery.';
  END IF;
  v_disp := COALESCE(p_disponivel,false) AND v_prod.ativo AND p_quantidade > 0;
  UPDATE public.produtos
     SET estoque=p_quantidade, controla_estoque=true, disponivel=v_disp
   WHERE id=p_produto_id;
  INSERT INTO public.estoque_delivery_movimentos(
    produto_id,usuario_id,quantidade_anterior,quantidade_nova,
    disponivel_anterior,disponivel_nova,motivo
  ) VALUES (
    p_produto_id,auth.uid(),v_prod.estoque,p_quantidade,
    v_prod.disponivel,v_disp,NULLIF(btrim(COALESCE(p_motivo,'')),'')
  );
  RETURN QUERY SELECT p_produto_id,p_quantidade,v_disp;
END;
$$;
REVOKE ALL ON FUNCTION public.atualizar_estoque_delivery(uuid,integer,boolean,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.atualizar_estoque_delivery(uuid,integer,boolean,text) TO authenticated;

-- Nova RPC: valida preço e disponibilidade no banco, bloqueia estoque com FOR UPDATE,
-- cria o pedido já confirmado e deixa os gatilhos existentes baixarem o estoque na
-- mesma transação. Itens de combo usam componentes selecionados pelo cliente.
CREATE OR REPLACE FUNCTION public.criar_pedido_publico_automatico(
  p_cliente_nome text,
  p_telefone text,
  p_endereco text,
  p_numero_casa text,
  p_bairro text,
  p_referencia text,
  p_total numeric,
  p_forma_pagamento text,
  p_observacoes text,
  p_itens jsonb
)
RETURNS TABLE(pedido_id uuid, numero integer, status public.pedido_status)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamp;
  v_dow smallint;
  v_hora time;
  v_open public.delivery_funcionamento%ROWTYPE;
  v_cfg public.configuracoes%ROWTYPE;
  v_item jsonb;
  v_comp jsonb;
  v_prod public.produtos%ROWTYPE;
  v_comp_prod public.produtos%ROWTYPE;
  v_id uuid;
  v_num integer;
  v_q integer;
  v_cq integer;
  v_preco numeric;
  v_soma numeric := 0;
  v_salgados integer := 0;
  v_component_count integer;
  v_combo_size integer;
  v_bebida record;
  v_status public.pedido_status := 'confirmado';
  v_phone text;
BEGIN
  IF p_cliente_nome IS NULL OR length(btrim(p_cliente_nome)) < 2 THEN
    RAISE EXCEPTION 'Informe seu nome.';
  END IF;
  v_phone := regexp_replace(COALESCE(p_telefone,''), '\D', '', 'g');
  IF length(v_phone) < 10 OR length(v_phone) > 13 THEN
    RAISE EXCEPTION 'Informe um WhatsApp válido com DDD.';
  END IF;
  IF p_endereco IS NULL OR length(btrim(p_endereco)) < 3 OR p_bairro IS NULL OR length(btrim(p_bairro)) < 2 THEN
    RAISE EXCEPTION 'Informe endereço e bairro para entrega.';
  END IF;
  IF p_forma_pagamento IS NULL OR p_forma_pagamento NOT IN ('pix','dinheiro','cartao') THEN
    RAISE EXCEPTION 'Forma de pagamento inválida.';
  END IF;
  IF p_itens IS NULL OR jsonb_typeof(p_itens) <> 'array' OR jsonb_array_length(p_itens) = 0 OR jsonb_array_length(p_itens) > 50 THEN
    RAISE EXCEPTION 'Itens do pedido inválidos.';
  END IF;

  SELECT * INTO v_cfg FROM public.configuracoes WHERE id = 1;
  SELECT * INTO v_open FROM public.delivery_funcionamento WHERE id = 1;
  v_now := now() AT TIME ZONE 'America/Boa_Vista';
  v_dow := extract(dow FROM v_now)::smallint;
  v_hora := v_now::time;
  IF COALESCE(v_cfg.loja_aberta, true) = false THEN
    RAISE EXCEPTION 'A loja está temporariamente fechada. Funcionamos de segunda a sábado, das 14h40 às 17h.';
  END IF;
  IF NOT COALESCE(v_cfg.loja_abertura_manual, false) THEN
    IF v_open.id IS NULL OR NOT (v_dow = ANY(v_open.dias))
       OR v_hora < COALESCE(NULLIF(v_open.hora_abertura,''),'14:40')::time
       OR v_hora >= COALESCE(NULLIF(v_open.hora_fechamento,''),'17:00')::time THEN
      RAISE EXCEPTION 'Estamos fora do horário. Funcionamos de segunda a sábado, das 14h40 às 17h.';
    END IF;
  END IF;

  -- Bloqueia todas as linhas de produtos envolvidas em ordem estável.
  PERFORM 1
    FROM public.produtos p
   WHERE p.id IN (
     SELECT (x->>'produto_id')::uuid
       FROM jsonb_array_elements(p_itens) x
      WHERE COALESCE(x->>'produto_id','') <> ''
     UNION
     SELECT (c->>'produto_id')::uuid
       FROM jsonb_array_elements(p_itens) x
       CROSS JOIN LATERAL jsonb_array_elements(COALESCE(x->'componentes','[]'::jsonb)) c
      WHERE COALESCE(c->>'produto_id','') <> ''
   )
   ORDER BY p.id
   FOR UPDATE;

  -- Valida cada item principal contra o cadastro oficial.
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_itens)
  LOOP
    IF COALESCE(v_item->>'produto_id','') = '' THEN
      RAISE EXCEPTION 'Item sem identificação no catálogo. Atualize o aplicativo e tente novamente.';
    END IF;
    v_id := (v_item->>'produto_id')::uuid;
    v_q := COALESCE((v_item->>'quantidade')::integer,0);
    IF v_q < 1 OR v_q > 50 THEN RAISE EXCEPTION 'Quantidade inválida.'; END IF;
    SELECT * INTO v_prod FROM public.produtos WHERE id = v_id;
    IF NOT FOUND OR NOT v_prod.ativo OR NOT v_prod.disponivel THEN
      RAISE EXCEPTION 'Produto indisponível: %', COALESCE(v_prod.nome,'produto');
    END IF;
    v_preco := COALESCE(v_prod.preco_promocional, v_prod.preco);
    IF v_prod.controla_estoque AND v_prod.estoque < v_q THEN
      RAISE EXCEPTION 'Estoque insuficiente para % (disponível: %).', v_prod.nome, v_prod.estoque;
    END IF;

    IF v_prod.is_combo THEN
      v_combo_size := NULLIF(substring(v_prod.nome FROM '^Combo ([0-9]+) salgados'), '')::integer;
      IF v_combo_size IS NULL THEN RAISE EXCEPTION 'Combo sem quantidade configurada: %', v_prod.nome; END IF;
      v_component_count := 0;
      FOR v_comp IN SELECT value FROM jsonb_array_elements(COALESCE(v_item->'componentes','[]'::jsonb))
      LOOP
        v_id := (v_comp->>'produto_id')::uuid;
        v_cq := COALESCE((v_comp->>'quantidade')::integer,0);
        IF v_cq < 1 THEN RAISE EXCEPTION 'Componente de combo inválido.'; END IF;
        SELECT * INTO v_comp_prod FROM public.produtos WHERE id = v_id FOR UPDATE;
        IF NOT FOUND OR NOT v_comp_prod.ativo OR NOT v_comp_prod.disponivel OR NOT v_comp_prod.controla_estoque OR v_comp_prod.is_combo THEN
          RAISE EXCEPTION 'Salgado selecionado indisponível no combo.';
        END IF;
        IF v_comp_prod.estoque < v_cq THEN
          RAISE EXCEPTION 'Estoque insuficiente para % (disponível: %).', v_comp_prod.nome, v_comp_prod.estoque;
        END IF;
        v_component_count := v_component_count + v_cq;
      END LOOP;
      IF v_component_count <> v_combo_size * v_q THEN
        RAISE EXCEPTION 'Escolha exatamente % salgados para cada combo.', v_combo_size;
      END IF;
      v_salgados := v_salgados + v_component_count;
    ELSE
      IF v_prod.nome ILIKE '%salgado%' OR v_prod.nome ILIKE '%coxinha%' OR v_prod.nome ILIKE '%risole%' OR v_prod.nome ILIKE '%apolo%' OR v_prod.nome ILIKE '%enroladinho%' THEN
        v_salgados := v_salgados + v_q;
      END IF;
    END IF;
    v_soma := v_soma + (v_preco * v_q);
  END LOOP;

  IF v_salgados < COALESCE(v_cfg.pedido_minimo_salgados,3) THEN
    RAISE EXCEPTION 'Pedido mínimo de % salgados.', COALESCE(v_cfg.pedido_minimo_salgados,3);
  END IF;
  IF p_total IS NULL OR abs(p_total - v_soma) > 0.01 THEN
    RAISE EXCEPTION 'O total do pedido mudou. Atualize o carrinho e confira os preços.';
  END IF;
  IF v_soma < 21 OR v_soma > 5000 THEN
    RAISE EXCEPTION 'Valor total fora dos limites permitidos.';
  END IF;

  INSERT INTO public.pedidos (
    tipo, origem, canal_origem, cliente_nome, telefone, modalidade,
    endereco, numero_casa, bairro, referencia, subtotal, taxa_entrega,
    desconto, total, valor_pago, forma_pagamento, status, observacoes
  ) VALUES (
    'pedido','loja',CASE WHEN COALESCE(p_observacoes,'') ILIKE 'Pedido pelo WhatsApp%' THEN 'whatsapp' ELSE 'site' END,btrim(p_cliente_nome),v_phone,'delivery',
    btrim(p_endereco),NULLIF(btrim(COALESCE(p_numero_casa,'')),''),btrim(p_bairro),
    NULLIF(btrim(COALESCE(p_referencia,'')),''),v_soma,0,0,v_soma,0,
    p_forma_pagamento,v_status,p_observacoes
  ) RETURNING id, pedidos.numero INTO v_id, v_num;

  -- Grava item principal com preço real. Em combos, produto_id fica NULL para
  -- não baixar o combo como se fosse um produto físico.
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_itens)
  LOOP
    SELECT * INTO v_prod FROM public.produtos WHERE id=(v_item->>'produto_id')::uuid;
    v_q := (v_item->>'quantidade')::integer;
    v_preco := COALESCE(v_prod.preco_promocional,v_prod.preco);
    INSERT INTO public.pedido_itens(pedido_id,produto_id,nome,quantidade,preco_unitario,subtotal)
    VALUES(v_id,CASE WHEN v_prod.is_combo THEN NULL ELSE v_prod.id END,v_prod.nome,v_q,v_preco,v_preco*v_q);

    IF v_prod.is_combo THEN
      -- Componentes escolhidos pelo cliente (salgados), com preço zero pois
      -- o valor do combo já está no item principal; gatilho baixa estoque.
      FOR v_comp IN SELECT value FROM jsonb_array_elements(COALESCE(v_item->'componentes','[]'::jsonb))
      LOOP
        SELECT * INTO v_comp_prod FROM public.produtos WHERE id=(v_comp->>'produto_id')::uuid;
        v_cq := (v_comp->>'quantidade')::integer;
        INSERT INTO public.pedido_itens(pedido_id,produto_id,nome,quantidade,preco_unitario,subtotal)
        VALUES(v_id,v_comp_prod.id,v_comp_prod.nome||' (componente do combo)',v_cq,0,0);
      END LOOP;
      -- Bebida vinculada ao combo: baixa exatamente uma por unidade do combo.
      FOR v_bebida IN
        SELECT p.id,p.nome,ci.quantidade
          FROM public.produto_combo_itens ci
          JOIN public.produtos p ON p.id=ci.produto_id
         WHERE ci.combo_id=v_prod.id AND ci.tipo_componente='bebida'
      LOOP
        IF v_bebida.id IS NOT NULL THEN
          INSERT INTO public.pedido_itens(pedido_id,produto_id,nome,quantidade,preco_unitario,subtotal)
          VALUES(v_id,v_bebida.id,v_bebida.nome||' (componente do combo)',v_bebida.quantidade*v_q,0,0);
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  RETURN QUERY SELECT v_id,v_num,v_status;
END;
$$;

REVOKE ALL ON FUNCTION public.criar_pedido_publico_automatico(text,text,text,text,text,text,numeric,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.criar_pedido_publico_automatico(text,text,text,text,text,text,numeric,text,text,jsonb) TO anon, authenticated;
-- A antiga RPC aceitava preços e IDs nulos enviados pelo cliente; bloqueia seu uso público.
REVOKE ALL ON FUNCTION public.criar_pedido_publico(text,text,text,text,text,text,numeric,text,text,jsonb) FROM PUBLIC, anon, authenticated;

COMMIT;
