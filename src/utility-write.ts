import { api } from "./api.ts";
import { useToast } from "./hooks.ts";
export function useUtilityWrite(reload: () => Promise<unknown>) {
  const toast = useToast();
  return (audit: number, text: string, label = "Undo") => {
    void reload();
    toast({
      kind: "ok",
      text,
      action: {
        label,
        run: () =>
          void api("audit/" + audit + "/undo", { method: "POST" })
            .then(reload)
            .catch((e) => toast({ kind: "error", text: e.message })),
      },
    });
  };
}
