import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: () => ({ select: () => ({ order: async () => ({ data: [], error: null }) }) }),
    storage: { from: () => ({ getPublicUrl: () => ({ data: { publicUrl: "https://example.invalid/song.mp3" } }) }) },
  },
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: [], isPending: false, isError: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: () => ReactNode }) => ({ options }),
}));
vi.mock("@/components/music/AppShell", () => ({
  PageHeader: ({ title, description }: { title: string; description?: string }) => (
    <header><h1>{title}</h1>{description && <p>{description}</p>}</header>
  ),
}));

import { AdminMusicLibrary } from "@/components/music/AdminMusicLibrary";
import { Route } from "@/routes/privacidade";

afterEach(() => cleanup());

it("explica nuvem, IA, permissões e direitos autorais", () => {
  const Page = Route.options.component;
  if (!Page) throw new Error("Página ausente");
  render(<Page />);
  expect(screen.getByRole("heading", { name: "Privacidade e termos" })).toBeInTheDocument();
  expect(screen.getByText(/Playlist com IA só funciona logado/)).toBeInTheDocument();
  expect(screen.getByText(/Não publique no catálogo música de terceiros sem licença/)).toBeInTheDocument();
  expect(screen.getByText(/Notificações e serviço de mídia/)).toBeInTheDocument();
});

it("só libera publicar música pública após confirmar direitos", () => {
  render(<AdminMusicLibrary />);
  const publish = screen.getByRole("button", { name: /PUBLICAR PARA TODOS/ });
  expect(publish).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox"));
  expect(publish).toBeEnabled();
});
