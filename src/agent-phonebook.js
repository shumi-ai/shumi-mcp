/**
 * Listing file for the Agent Phonebook directory (directory.banksyai.com).
 *
 * The directory copied this server in from the MCP Registry as an unclaimed
 * entry (shumi-mcp#50). It treats a file at `/.well-known/agent-phonebook.json`
 * on the endpoint's own host as proof of ownership and re-reads it daily; to
 * leave the directory, remove the route. No account, key or secret is involved:
 * `report_key_sha256` and `agc_worker` are optional and deliberately left out.
 */
export const AGENT_PHONEBOOK_PATH = '/.well-known/agent-phonebook.json';

export function agentPhonebookListing() {
  return {
    agents: [
      {
        name: 'Shumi',
        description:
          'Crypto market intelligence: prices, funding rates, narratives, regime, and delta-neutral research.',
        // Must be on the host that serves this file.
        endpoint: 'https://mcp.shumi.ai/mcp',
        protocol: 'mcp',
        homepage: 'https://shumi.ai',
        tags: ['crypto', 'market-data', 'trading', 'sentiment', 'funding-rates'],
      },
    ],
  };
}
