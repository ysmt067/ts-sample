import { CloudTasksClient } from '@google-cloud/tasks';
import { credentials } from '@grpc/grpc-js';
import { config } from './config';

/**
 * Cloud Tasks のクライアントを作る
 *
 * emulatorHost（CLOUD_TASKS_EMULATOR_HOST）があれば、TLS なしの gRPC でエミュレーターに接続する。
 * なければ Application Default Credentials で本物の Cloud Tasks に接続する。
 */
export function createCloudTasksClient(
	emulatorHost: string | undefined = config.emulatorHost,
): CloudTasksClient {
	if (!emulatorHost) return new CloudTasksClient();
	const [servicePath, port = '8123'] = emulatorHost.split(':');
	return new CloudTasksClient({
		servicePath,
		port: Number(port),
		sslCreds: credentials.createInsecure(),
	});
}
