import { configProblems, loadConfig } from './config.js';
import { VERSION, createApp } from './app.js';

const config = loadConfig();
const problems = configProblems(config);
if (problems.length) {
  console.error(`FleetSound cannot start:\n- ${problems.join('\n- ')}\nSee .env.example.`);
  process.exit(1);
}

// A stray rejection (a Discord API hiccup, say) is logged instead of taking the bot down.
process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));

const app = await createApp(config);
let discordClient = null;

if (config.mode === 'production') {
  const { startDiscordGateway } = await import('./adapters/discordGateway.js');
  try {
    discordClient = await startDiscordGateway({ config, ...app });
  } catch (err) {
    console.error(`Discord login failed: ${err.message}`);
    await app.close(); // also stops go-librespot, so it doesn't linger on its port
    process.exit(1);
  }
}

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nReceived ${signal}, shutting down FleetSound cleanly...`);
  try {
    app.output?.disconnect();
    await discordClient?.destroy();
    await app.close();
  } catch (err) {
    console.error('Shutdown error:', err);
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

app.server.listen(config.port, () => {
  const auth = { discord: 'Discord sign-in', token: 'access token required', open: 'open access' }[app.auth.mode];
  console.log(`FleetSound ${VERSION} running on http://localhost:${config.port} (mode: ${config.mode}, ${auth})`);
});
