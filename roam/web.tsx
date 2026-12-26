import { Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
  ErrorLine,
  type MakeProps,
  NeurologyIcon,
  RowList,
  type ThingSettingsProps,
  thingPage,
  useAction,
  useMakeState,
  useMe,
  useMessages,
  useMessageText,
} from "@earendil-works/pi-roam/v1/web";
import { ModelsRefreshedRow, ModelsRow } from "@earendil-works/pi-roam/v1/web/providers";
import { Antigravity, messages } from "./contract.ts";

const read = ["info", "models", "modelsRefreshedAt"] as const;

function Make({ onState }: MakeProps<Record<string, never>>) {
  const { t } = useMessages(messages);
  const me = useMe();
  const owner = me?.kind === "person" && me.owner;
  const refusal = t("ownerOnly");
  useMakeState(
    onState,
    () => (owner ? { kind: "ready", input: {} } : { kind: "missing", line: refusal }),
    [owner, refusal],
  );
  return <Text>{t("scope")}</Text>;
}

function Settings({ held, readOnly }: ThingSettingsProps<typeof Antigravity, typeof read>) {
  const { t } = useMessages(messages);
  const text = useMessageText();
  const { info, models, modelsRefreshedAt } = held.data;
  const refresh = readOnly ? undefined : held.can.manage?.refreshModels;
  const action = useAction(held.can.manage);
  return (
    <Stack align="stretch" gap="small">
      <Text>{t("scope")}</Text>
      <RowList>
        <ModelsRow models={models.rows} providerName={info.providerName} />
        <ModelsRefreshedRow
          refreshedAt={modelsRefreshedAt}
          refresh={
            refresh === undefined
              ? undefined
              : {
                  run: () => void action.run((ctx) => refresh({}, ctx)),
                  pending: action.pending,
                }
          }
        />
      </RowList>
      <ErrorLine
        text={
          action.error ?? (info.catalog.kind === "failed" ? text(info.catalog.message) : undefined)
        }
      />
    </Stack>
  );
}

export default defineFacet((_host, self) => {
  thingPage(self, Antigravity, {
    title: messages.message("title"),
    icon: NeurologyIcon,
    views: [],
    configuration: true,
    make: { component: Make },
    settings: { component: Settings, read },
  });
  self.contribute(Translations, messages.translations);
});
