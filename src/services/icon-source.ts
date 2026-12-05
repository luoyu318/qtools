// Plugin metadata contains embedded images prepared by the host. Never turn a
// manifest path, remote URL or arbitrary data URL into a host UI resource.
export const imageDataUrl = (value?: string | null): string | null => value
  && /^data:image\/(?:png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null;
