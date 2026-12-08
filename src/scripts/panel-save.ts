export type StatusKind = 'idle' | 'dirty' | 'saved' | 'busy' | 'error';

interface PanelWriter {
  save: () => Promise<void>;
  reload: () => Promise<void>;
  isDirty: () => boolean;
}

const writers = new Map<string, PanelWriter>();
const statuses = new Map<string, { text: string; kind: StatusKind }>();

export function registerPanelWriter(id: string, writer: PanelWriter): void {
  writers.set(id, writer);
}

export function panelWriter(id: string): PanelWriter | undefined {
  return writers.get(id);
}

export function panelStatus(id: string): { text: string; kind: StatusKind } | undefined {
  return statuses.get(id);
}

export function setPanelStatus(id: string, text: string, kind: StatusKind = 'idle'): void {
  const previous = statuses.get(id);
  if (previous?.text === text && previous.kind === kind) return;
  statuses.set(id, { text, kind });
  document.dispatchEvent(new Event('config:panel-status'));
}
