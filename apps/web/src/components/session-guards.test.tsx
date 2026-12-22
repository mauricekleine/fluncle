import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FollowButton } from "./follow-button";
import { SavedTracksSync } from "./saved-tracks-sync";

const useSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth-client", () => ({ authClient: { useSession } }));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ history: { replace: vi.fn() } }) }));

describe("a session payload without a user", () => {
  beforeEach(() => {
    useSession.mockReturnValue({ data: {}, error: null, isPending: false });
  });

  it("renders the follow control instead of throwing", () => {
    const html = renderToStaticMarkup(
      <FollowButton entityId="label-1" kind="label" name="Hospital Records" />,
    );

    expect(html).toContain('aria-label="Follow Hospital Records"');
  });

  it("renders the saved-tracks sync instead of throwing", () => {
    expect(
      renderToStaticMarkup(
        <QueryClientProvider client={new QueryClient()}>
          <SavedTracksSync />
        </QueryClientProvider>,
      ),
    ).toBe("");
  });
});
