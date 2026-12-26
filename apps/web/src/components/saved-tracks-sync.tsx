import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { authClient } from "@/lib/auth-client";
import { forgetSyncedTracks } from "@/lib/saved-tracks";
import { setSavedTracksUser, syncSavedTracksWhileSignedIn } from "@/lib/saved-tracks-sync";

export function SavedTracksSync(): null {
  const { data, error, isPending } = authClient.useSession();
  const queryClient = useQueryClient();
  const userId = data?.user?.id;
  const signedOut = !isPending && !error && !data;

  useEffect(() => {
    if (userId) {
      return syncSavedTracksWhileSignedIn(userId, () => {
        void queryClient.invalidateQueries({ queryKey: ["account"] });
      });
    }

    if (signedOut) {
      setSavedTracksUser(undefined);
      forgetSyncedTracks();
    }

    return undefined;
  }, [queryClient, signedOut, userId]);

  return null;
}
