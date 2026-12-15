interface Env {
  RUNNING_IN_DOCKER: Settings;
  DEFAULT_NUM_CTX: Settings;
  ANTHROPIC_API_KEY: string;
  ANTHROPIC_API_BASE_URL: string;
  OPENAI_API_KEY: string;
  GROQ_API_KEY: string;
  HuggingFace_API_KEY: string;
  OPEN_ROUTER_API_KEY: string;
  OLLAMA_API_BASE_URL: string;
  OPENAI_LIKE_API_KEY: string;
  OPENAI_LIKE_API_BASE_URL: string;
  OPENAI_LIKE_API_MODELS: string;
  TOGETHER_API_KEY: string;
  TOGETHER_API_BASE_URL: string;
  DEEPSEEK_API_KEY: string;
  LMSTUDIO_API_BASE_URL: string;
  GOOGLE_GENERATIVE_AI_API_KEY: string;
  MISTRAL_API_KEY: string;
  XAI_API_KEY: string;
  PERPLEXITY_API_KEY: string;
  AWS_BEDROCK_CONFIG: string;
  // Per-user usage monitoring (see docs/superpowers/specs/2026-11-27-per-user-api-usage-design.md)
  USAGE_DB?: D1Database;
  HISTORY_BLOBS?: R2Bucket;
  AUTH_USER_HEADER?: string;
  SECRETS_ENCRYPTION_KEY?: string;
  ADMIN_USERS?: string;
  AUTH_PROVIDER?: string;
  AUTH_LOGOUT_URL?: string;
  RAKIT_RUNTIME_MODE?: string;
  RAKIT_INTERNAL_SECRET?: string;
  GIT_PROXY_ALLOWED_HOSTS?: string;
  MCP_ALLOW_STDIO?: string;
  RAKIT_EGRESS_ALLOW?: string;
  RAKIT_EGRESS_DNS?: string;
  RAKIT_EGRESS_INTERNET?: string;
}
