type SentryConfigInput = {
  dsn?: string;
  environment: string;
  appName: 'admin' | 'kitchen';
};

type SentryConfig = {
  dsn?: string;
  enabled: boolean;
  environment: string;
  release: string;
  tracesSampleRate: number;
};

export function getSentryConfig(input: SentryConfigInput): SentryConfig {
  return {
    dsn: input.dsn,
    enabled: Boolean(input.dsn),
    environment: input.environment,
    release: `${input.appName}@0.1.0`,
    tracesSampleRate: input.environment === 'production' ? 0.2 : 1,
  };
}

