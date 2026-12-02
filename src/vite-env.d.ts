/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_PI_WEB?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
