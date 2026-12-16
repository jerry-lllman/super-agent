export const MODEL_PROVIDERS = [
  "dashscope",
  "deepseek",
  "openai",
  "custom",
] as const;

export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

export interface ModelProviderPreset {
  name: string;
  baseURL: string;
}

// 各 provider 的默认模型与官方兼容接口地址；自定义 provider 需在配置里显式填写
export const MODEL_PROVIDER_PRESETS: Record<ModelProvider, ModelProviderPreset> = {
  dashscope: {
    name: "qwen-plus-latest",
    baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  },
  deepseek: {
    name: "deepseek-v4.1-flash",
    baseURL: "https://api.deepseek.com",
  },
  openai: {
    name: "gpt-5",
    baseURL: "https://api.openai.com/v1",
  },
  custom: {
    name: "",
    baseURL: "",
  },
};
