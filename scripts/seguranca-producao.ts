/**
 * Confere e liga as proteções que ficam no Google, fora do código: cópias de segurança, volta no tempo, trava contra
 * exclusão do banco e o código do aplicativo autenticador.
 *
 * Uso (com a conta do dono do projeto, que precisa estar no plano Blaze):
 *   gcloud auth application-default login
 *   npm run seguranca:conferir   só lê e diz o que falta
 *   npm run seguranca:ligar      liga o que falta; rodar de novo não muda nada
 *
 * As cópias e a volta no tempo são cobradas pelo Google conforme o tamanho do banco. Veja docs/seguranca.md.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { applicationDefault } from 'firebase-admin/app';
import type { BaseAuth, MultiFactorConfig, ProjectConfigManager } from 'firebase-admin/auth';

type Json = Record<string, unknown>;

export interface GoogleProject {
  /** Chama a API do Firestore no endereço do banco; `path` vem depois do nome dele. */
  database: (method: 'GET' | 'POST' | 'PATCH', path: string, body?: Json) => Promise<Json>;
  signIn: Pick<ProjectConfigManager, 'getProjectConfig' | 'updateProjectConfig'>;
}

interface Protection {
  name: string;
  isOn: (project: GoogleProject) => Promise<boolean>;
  turnOn: (project: GoogleProject) => Promise<unknown>;
}

const DAY_SEC = 86_400;
const schedules = async (project: GoogleProject) => ((await project.database('GET', '/backupSchedules')).backupSchedules ?? []) as Json[];
const patchDatabase = (field: string, value: string) => (project: GoogleProject) =>
  project.database('PATCH', `?updateMask=${field}`, { [field]: value });
const databaseHas = (field: string, value: string) => async (project: GoogleProject) =>
  (await project.database('GET', ''))[field] === value;

export const PROTECTIONS: Protection[] = [
  {
    name: 'Cópia de segurança todo dia, guardada por 7 dias',
    isOn: async (project) => (await schedules(project)).some((schedule) => 'dailyRecurrence' in schedule),
    turnOn: (project) => project.database('POST', '/backupSchedules', { retention: `${7 * DAY_SEC}s`, dailyRecurrence: {} }),
  },
  {
    name: 'Cópia de segurança todo domingo, guardada por 4 semanas',
    isOn: async (project) => (await schedules(project)).some((schedule) => 'weeklyRecurrence' in schedule),
    // O Google aceita até 14 semanas, mas o contrato promete terminar a exclusão dos dados em até 60 dias (cláusula 11.2 do anexo).
    turnOn: (project) =>
      project.database('POST', '/backupSchedules', { retention: `${28 * DAY_SEC}s`, weeklyRecurrence: { day: 'SUNDAY' } }),
  },
  {
    name: 'Volta no tempo: o banco como estava em qualquer minuto dos últimos 7 dias',
    isOn: databaseHas('pointInTimeRecoveryEnablement', 'POINT_IN_TIME_RECOVERY_ENABLED'),
    turnOn: patchDatabase('pointInTimeRecoveryEnablement', 'POINT_IN_TIME_RECOVERY_ENABLED'),
  },
  {
    name: 'Trava contra exclusão do banco inteiro',
    isOn: databaseHas('deleteProtectionState', 'DELETE_PROTECTION_ENABLED'),
    turnOn: patchDatabase('deleteProtectionState', 'DELETE_PROTECTION_ENABLED'),
  },
  {
    name: 'Código do aplicativo autenticador disponível no login',
    isOn: async (project) =>
      ((await project.signIn.getProjectConfig()).multiFactorConfig?.providerConfigs ?? []).some(
        (provider) => provider.state === 'ENABLED' && provider.totpProviderConfig,
      ),
    turnOn: (project) =>
      project.signIn.updateProjectConfig({
        // Sem `state`, como na documentação do Firebase: ele é do código por SMS, que fica como está.
        multiFactorConfig: { providerConfigs: [{ state: 'ENABLED', totpProviderConfig: { adjacentIntervals: 5 } }] } as MultiFactorConfig,
      }),
  },
];

export interface ProtectionResult {
  name: string;
  status: 'on' | 'off' | 'turned_on' | 'failed';
  error?: string;
}

/** Uma proteção que falha não impede as outras. */
export async function reviewProtections(project: GoogleProject, { shouldTurnOn }: { shouldTurnOn: boolean }): Promise<ProtectionResult[]> {
  const results: ProtectionResult[] = [];
  for (const { name, isOn, turnOn } of PROTECTIONS) {
    try {
      if (await isOn(project)) {
        results.push({ name, status: 'on' });
      } else if (shouldTurnOn) {
        await turnOn(project);
        results.push({ name, status: 'turned_on' });
      } else {
        results.push({ name, status: 'off' });
      }
    } catch (err) {
      results.push({ name, status: 'failed', error: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

/** `adminUids`: quem é administrador geral pelo cadastro em `users`, e não pela permissão da conta. */
export async function findAdminsWithoutCode(auth: Pick<BaseAuth, 'listUsers'>, adminUids: string[]): Promise<string[]> {
  const found: string[] = [];
  let pageToken: string | undefined;
  do {
    const page = await auth.listUsers(1000, pageToken);
    for (const user of page.users) {
      const isAdmin = user.customClaims?.super_admin === true || adminUids.includes(user.uid);
      // O login do CampoPet só aceita o aplicativo: o código por SMS não conta.
      const hasCode = user.multiFactor?.enrolledFactors?.some((factor) => factor.factorId === 'totp');
      if (isAdmin && !hasCode) found.push(user.email || user.uid);
    }
    pageToken = page.pageToken;
  } while (pageToken);
  return found;
}

const LABELS: Record<ProtectionResult['status'], string> = { on: 'ligada', off: 'DESLIGADA', turned_on: 'ligada agora', failed: 'NÃO CONSEGUI CONFERIR' };

async function connect(): Promise<GoogleProject> {
  const { projectId, firestoreDatabaseId } = JSON.parse(readFileSync('firebase-applet-config.json', 'utf8')) as {
    projectId: string;
    firestoreDatabaseId?: string;
  };
  const credential = applicationDefault();
  // Sem esta checagem, a falta de acesso apareceria como cinco proteções que não deu para conferir.
  await credential.getAccessToken().catch(() => {
    throw new Error('sem acesso ao Google. Rode antes: gcloud auth application-default login');
  });
  const base = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${firestoreDatabaseId || '(default)'}`;
  const { adminAuth } = await import('../server/firebaseAdmin.ts');
  return {
    signIn: adminAuth.projectConfigManager(),
    database: async (method, path, body) => {
      const { access_token: token } = await credential.getAccessToken();
      const { quotaProjectId } = credential as { quotaProjectId?: string };
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          ...(quotaProjectId ? { 'x-goog-user-project': quotaProjectId } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
      const data = (await response.json().catch(() => ({}))) as Json;
      if (!response.ok) throw new Error((data.error as { message?: string } | undefined)?.message || `O Google respondeu ${response.status}`);
      return data;
    },
  };
}

async function main() {
  const shouldTurnOn = process.argv.includes('--ligar');
  const project = await connect();
  const results = await reviewProtections(project, { shouldTurnOn });
  for (const { name, status, error } of results) console.log(`${LABELS[status]}: ${name}${error ? ` (${error})` : ''}`);

  const { adminAuth, adminDb } = await import('../server/firebaseAdmin.ts');
  const profiles = await adminDb.collection('users').where('role', '==', 'super_admin').get();
  const adminUids = profiles.docs.filter((profile) => profile.data().active === true).map((profile) => profile.id);
  for (const admin of await findAdminsWithoutCode(adminAuth, adminUids)) {
    console.log(`SEM O CÓDIGO: administrador geral ${admin}. A pessoa liga na aba Segurança do painel.`);
  }

  if (results.some(({ status }) => status === 'off')) console.log('\nPara ligar o que falta: npm run seguranca:ligar');
  if (results.some(({ status }) => status === 'off' || status === 'failed')) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('Falha na conferência:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
