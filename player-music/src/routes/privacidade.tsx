import { createFileRoute } from "@tanstack/react-router";
import { PageHeader } from "@/components/music/AppShell";

export const Route = createFileRoute("/privacidade")({
  head: () => ({
    meta: [
      { title: "Privacidade e termos — Player Music" },
      { name: "description", content: "Quais dados o Player Music usa, permissões e regras de uso." },
      { property: "og:title", content: "Privacidade e termos — Player Music" },
      { property: "og:description", content: "Dados, permissões, conta, nuvem, IA e direitos autorais no Player Music." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: PrivPage,
});

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2 rounded-2xl bg-card p-4">
      <h2 className="text-lg font-bold">{title}</h2>
      {children}
    </section>
  );
}

function PrivPage() {
  return (
    <div className="space-y-4 text-sm">
      <PageHeader title="Privacidade e termos" description="Atualizado em 13/12/2026. Linguagem simples, sem garantia jurídica." />

      <Section title="Uso local, sem conta">
        <p className="text-muted-foreground">
          Para ouvir arquivos do seu aparelho não é preciso conta. Músicas importadas, capas escolhidas, favoritos, playlists, fila,
          histórico, volume, tema e ponto de reprodução ficam neste aparelho. Limpar os dados ou desinstalar pode apagar a biblioteca
          local; guarde cópia dos arquivos originais.
        </p>
      </Section>

      <Section title="Conta, nuvem e catálogo público (opcionais)">
        <p className="text-muted-foreground">
          Se você criar conta, o serviço de login guarda e-mail e dados de acesso; a senha não fica em texto puro no aplicativo.
          Recursos acionados por você podem guardar na nuvem: cópia privada de áudio da sua conta, metadados de backup da biblioteca
          (sem link de reprodução no backup) e seu nível de acesso. Administradores podem publicar músicas no catálogo público; nesse
          caso, título, artista e arquivo ficam disponíveis para outros usuários ouvirem e baixarem.
        </p>
        <p className="text-muted-foreground">
          Ações administrativas podem ficar registradas com conta, data e ação para segurança e auditoria.
        </p>
      </Section>

      <Section title="Modo privado, nick, offline e Sertanejo do Momento">
        <p className="text-muted-foreground">
          O modo privado/pessoal vem ligado: o aplicativo mostra suas músicas e as faixas originais do Sertanejo do Momento,
          sem catálogo público, publicar, compartilhar ou exportar. Você pode importar músicas do seu celular para ouvir offline;
          baixe/guarde somente músicas suas ou autorizadas/licenciadas. Downloads offline podem ser apagados na Biblioteca ou em
          Armazenamento para liberar espaço. As 3 faixas sertanejas embutidas são originais geradas para o Player Music, sem copiar
          música ou artista famoso.
        </p>
        <p className="text-muted-foreground">
          Conta por nick usa nick + senha para facilitar a entrada. Conta só com nick não recebe link de recuperação; guarde bem a
          senha ou crie conta por e-mail real se quiser recuperação automática.
        </p>
      </Section>

      <Section title="IA e serviços externos">
        <p className="text-muted-foreground">
          Playlist com IA só funciona logado e envia ao serviço de IA o pedido escrito e metadados da biblioteca (como título e artista),
          não o áudio. A busca de foto/capa pode enviar o nome do artista para serviços públicos de imagem e música. Esses serviços têm
          regras próprias. Não use a IA para tentar burlar direitos autorais ou acessar conteúdo protegido.
        </p>
      </Section>

      <Section title="Permissões do Android">
        <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
          <li><b>Arquivos/áudios e pastas:</b> somente para importar o que você escolher ou autorizar.</li>
          <li><b>Notificações e serviço de mídia:</b> mostrar controles e manter a reprodução em segundo plano, se você ativar.</li>
          <li><b>Internet:</b> conta, nuvem, catálogo público, capas e IA.</li>
          <li>Não pedimos localização, microfone, contatos ou câmera.</li>
        </ul>
        <p className="text-muted-foreground">Você pode negar ou retirar permissões nas configurações do Android; alguns recursos podem parar.</p>
      </Section>

      <Section title="Seus direitos e controle">
        <p className="text-muted-foreground">
          Você pode exportar informações da biblioteca, excluir músicas locais e deixar de usar os recursos de conta/nuvem. Para pedir
          acesso, correção ou exclusão de dados da conta, fale com o responsável pelo aplicativo. Dados que precisem ser mantidos por
          segurança, auditoria ou obrigação legal podem ser retidos pelo prazo necessário.
        </p>
      </Section>

      <Section title="Termos de uso e direitos autorais">
        <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
          <li>Importe e ouça somente músicas que você tem direito de usar.</li>
          <li>Não publique no catálogo música de terceiros sem licença ou autorização.</li>
          <li>Não tente acessar conta, biblioteca privada ou área administrativa de outra pessoa.</li>
          <li>Não use o aplicativo para spam, fraude, código malicioso ou violação de direitos.</li>
          <li>Conteúdo publicado sem direito pode ser removido e o acesso administrativo pode ser suspenso.</li>
        </ul>
        <p className="text-muted-foreground">
          O aplicativo pode falhar por internet, bateria, permissões ou limites do aparelho. Mantenha cópia dos seus arquivos importantes.
        </p>
      </Section>
    </div>
  );
}
