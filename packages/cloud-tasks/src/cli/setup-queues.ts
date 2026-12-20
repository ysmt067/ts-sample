/**
 * キューを作る（既にあれば何もしない）
 *
 *   CLOUD_TASKS_EMULATOR_HOST=localhost:8123 pnpm setup:queues
 */
import { createCloudTasksClient } from '../client';
import { config } from '../config';
import { ensureQueues, queueDefinitions } from '../queues';

async function main() {
	const client = createCloudTasksClient();
	const names = await ensureQueues(client, {
		projectId: config.projectId,
		location: config.location,
		prefix: config.queuePrefix,
	});
	console.log(
		`Project: ${config.projectId}${config.emulatorHost ? ' (emulator)' : ''}`,
	);
	for (const [key, name] of Object.entries(names)) {
		const { retry, rateLimits } =
			queueDefinitions[key as keyof typeof queueDefinitions];
		console.log(name, { retry, rateLimits });
	}
	await client.close();
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
