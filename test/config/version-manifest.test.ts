import * as fs from 'node:fs';
import * as cdk from 'aws-cdk-lib/core';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { applicationRepos } from '../../lib/config/constants.ts';
import {
  getImageArtifact,
  getLambdaDockerImageCode,
  VERSION_MANIFEST_PATH,
  type VersionManifest,
  _resetManifestCache,
  _loadManifestFromData,
} from '../../lib/config/version-manifest.ts';

/**
 * Manifest contents used across tests. Mirrors version-manifests/latest.json.
 */
const MANIFEST: VersionManifest = {
  schemaVersion: '2.0.0',
  repositories: {
    // order-processor - lambda only
    'order-processor': {
      source: 'example-org/order-processor',
      packages: {
        main: {
          lambdas: {
            'order-processor': {
              latest: {
                bucket: 'my-artifacts-bucket',
                key: 'lambdas/order-processor/v1.2.3.zip',
                objectVersion: 'abc123VersionId',
                version: '1.2.3',
                commitSha: 'abc1234',
              },
            },
          },
        },
      },
    },

    // payment-service - image only
    'payment-service': {
      source: 'example-org/payment-service',
      packages: {
        main: {
          images: {
            'payment-service': {
              latest: {
                repository: '123456789012.dkr.ecr.us-east-1.amazonaws.com/payment-service',
                imageTag: 'v2.0.1',
                version: '2.0.1',
                commitSha: '789abcd',
              },
            },
          },
        },
      },
    },

    // pinned-service - pinned at 1.0.0 while 2.0.0 is the latest published
    'pinned-service': {
      source: 'example-org/pinned-service',
      packages: {
        main: {
          images: {
            api: {
              latest: {
                repository: '123456789012.dkr.ecr.us-east-1.amazonaws.com/pinned-service',
                imageTag: 'api-2.0.0',
                version: '2.0.0',
                commitSha: 'bbbb222',
              },
              pinned: {
                repository: '123456789012.dkr.ecr.us-east-1.amazonaws.com/pinned-service',
                imageTag: 'api-1.0.0',
                version: '1.0.0',
                commitSha: 'aaaa111',
              },
              pinReason: '2.0.0 breaks the frobnicator, see incident 42',
            },
          },
        },
      },
    },

    // multi-artifact-service - multiple images + one lambda
    'multi-artifact-service': {
      source: 'example-org/multi-artifact-service',
      packages: {
        main: {
          images: {
            worker: {
              latest: {
                repository: '123456789012.dkr.ecr.us-east-1.amazonaws.com/multi-artifact-service',
                imageTag: 'worker-1.0.0',
                version: '1.0.0',
                commitSha: 'cafe1234',
              },
            },
            api: {
              latest: {
                repository: '123456789012.dkr.ecr.us-east-1.amazonaws.com/multi-artifact-service',
                imageTag: 'api-1.0.0',
                version: '1.0.0',
                commitSha: 'cafe1234',
              },
            },
          },
          lambdas: {
            webhook: {
              latest: {
                bucket: 'my-artifacts-bucket',
                key: 'lambdas/multi-artifact-service/webhook-1.0.0.zip',
                objectVersion: 'cafe1234VersionId',
                version: '1.0.0',
                commitSha: 'cafe1234',
              },
            },
          },
        },
      },
    },
  },
};

beforeEach(() => {
  _resetManifestCache();
  _loadManifestFromData(MANIFEST);
});

afterEach(() => {
  _resetManifestCache();
});

describe('getImageArtifact', () => {
  test('returns a named image artifact', () => {
    const config = getImageArtifact('multi-artifact-service', 'main', 'worker');

    expect(config.repository).toContain('ecr');
    expect(config.imageTag).toBe('worker-1.0.0');
    expect(config.version).toBe('1.0.0');
  });

  test('returns different named artifacts from the same repo', () => {
    const worker = getImageArtifact('multi-artifact-service', 'main', 'worker');
    const api = getImageArtifact('multi-artifact-service', 'main', 'api');

    expect(worker.imageTag).toBe('worker-1.0.0');
    expect(api.imageTag).toBe('api-1.0.0');
    expect(worker.repository).toBe(api.repository);
  });
});

describe('pinned entries', () => {
  test('resolves the pinned block, not the newer latest', () => {
    const config = getImageArtifact('pinned-service', 'main', 'api');

    expect(config.version).toBe('1.0.0');
    expect(config.imageTag).toBe('api-1.0.0');
    expect(config.commitSha).toBe('aaaa111');
  });
});

describe('package identity', () => {
  test('resolves the same artifact name independently in two packages', () => {
    const manifest = structuredClone(MANIFEST);
    const repo = manifest.repositories['multi-artifact-service']!;
    repo.packages['another'] = {
      images: { worker: structuredClone(repo.packages['main']!.images!['worker']!) },
    };
    const image = repo.packages['another'].images!['worker']!.latest;
    image.imageTag = 'multi-artifact-service.another.worker.2.0.0';
    image.version = '2.0.0';
    _loadManifestFromData(manifest);

    expect(getImageArtifact('multi-artifact-service', 'main', 'worker').version).toBe('1.0.0');
    expect(getImageArtifact('multi-artifact-service', 'another', 'worker').imageTag).toBe(
      'multi-artifact-service.another.worker.2.0.0'
    );
    expect(() => getImageArtifact('multi-artifact-service', 'missing', 'worker')).toThrow(
      /missing\/images\/worker/
    );
  });

  test('rejects the old manifest schema', () => {
    expect(() => _loadManifestFromData({ ...MANIFEST, schemaVersion: '1.0.0' })).toThrow(
      /schemaVersion 2.0.0/
    );
  });

  test('rejects flat repository entries', () => {
    const legacy = {
      ...MANIFEST,
      repositories: { old: { source: 'org/old', packages: {}, images: {} } },
    };
    expect(() => _loadManifestFromData(legacy)).toThrow(/package-scoped manifest entries/);
  });
});

describe('getLambdaDockerImageCode', () => {
  test('builds container-image Lambda code referencing the ECR repository and image tag', () => {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, 'Test', {
      env: { account: '111111111111', region: 'us-east-1' },
    });
    const artifact = getImageArtifact('payment-service', 'main', 'payment-service');
    new lambda.DockerImageFunction(stack, 'Fn', {
      code: getLambdaDockerImageCode(stack, 'PaymentRepo', artifact),
    });

    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::Lambda::Function', {
      PackageType: 'Image',
      Code: {
        ImageUri: {
          'Fn::Join': Match.arrayWith([
            Match.arrayWith([Match.stringLikeRegexp('/payment-service:v2\\.0\\.1$')]),
          ]),
        },
      },
    });
  });

  test('throws when the repository URI is not a recognizable ECR URI', () => {
    const stack = new cdk.Stack();
    expect(() =>
      getLambdaDockerImageCode(stack, 'BadRepo', {
        repository: 'docker.io/library/nginx',
        imageTag: 'latest',
        version: '0.0.0',
        commitSha: 'abc1234',
      })
    ).toThrow(/Unrecognized ECR repository URI/);
  });
});

describe('committed manifest file', () => {
  test('loads from disk and holds only entries from known application repos', () => {
    const manifest = JSON.parse(fs.readFileSync(VERSION_MANIFEST_PATH, 'utf-8')) as VersionManifest;

    expect(manifest.schemaVersion).toBe('2.0.0');
    const sources = applicationRepos.map((repo) => `${repo.org}/${repo.repo}`);
    for (const [repoName, repo] of Object.entries(manifest.repositories)) {
      expect(sources).toContain(repo.source);
      expect(repo.source.endsWith(`/${repoName}`)).toBe(true);
    }
  });
});

describe('error handling', () => {
  test('throws when artifact is not in the manifest', () => {
    expect(() => getImageArtifact('nonexistent-repo', 'main', 'nonexistent')).toThrow(
      /nonexistent-repo\/main\/images\/nonexistent.*not found/
    );
  });
});
