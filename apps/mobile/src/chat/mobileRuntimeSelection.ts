import type { ChatProvider, ProviderModelCatalog } from "../types";

export type MobileRuntimeSelection = {
  provider: ChatProvider;
  model: string;
  effort: string | null;
  speed: string | null;
};

export type MobileModelOption = ProviderModelCatalog["models"][number];

export function selectMobileModel(
  current: MobileRuntimeSelection,
  provider: ChatProvider,
  option: MobileModelOption,
): MobileRuntimeSelection {
  const sameRuntime = current.provider === provider && current.model === option.model;
  const effort = sameRuntime || (!!current.effort && option.effortLevels?.includes(current.effort))
    ? current.effort
    : null;
  return {
    provider,
    model: option.model,
    effort,
    speed: sameRuntime ? current.speed : null,
  };
}

export function selectMobileEffort(
  current: MobileRuntimeSelection,
  effort: string | null,
): MobileRuntimeSelection {
  return { ...current, effort };
}

export function mobileEffortLabel(effort: string) {
  return effort
    .replace(/[-_]+/gu, " ")
    .replace(/\b\p{L}/gu, (character) => character.toLocaleUpperCase());
}
