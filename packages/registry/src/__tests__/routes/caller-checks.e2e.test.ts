// Portfolio standard 1: every public function checks its caller. One block
// per route family that used to trust whatever wallet the request named, or
// that never answered a signed-in caller at all.

import crypto from 'crypto';
import request from 'supertest';
import { ethers } from 'ethers';
import app from '../../index';
import { completeOAuthFlow, createTestWallet, loginWithWallet, signApproveChallenge, signRegisterAppChallenge } from '../testSigning';

jest.mock('../../services/genesisConfigLimits', () => {
  const actual = jest.requireActual('../../services/genesisConfigLimits');
  return { ...actual, verifyNFTOwnership: jest.fn(actual.verifyNFTOwnership) };
});
import * as genesisConfigLimits from '../../services/genesisConfigLimits';
const nftMock = genesisConfigLimits.verifyNFTOwnership as jest.Mock;

const REDIRECT = 'http://localhost:3000/callback';
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function registerApp(wallet: ethers.Wallet) {
  const appId = 'caller-checks-' + crypto.randomBytes(4).toString('hex');
  const name = 'Caller Checks';
  const { signature, timestamp } = await signRegisterAppChallenge(wallet, { appId, name });
  const res = await request(app).post('/api/v1/oauth/register-app')
    .send({ appId, name, redirectUris: [REDIRECT], wallet: wallet.address, signature, timestamp }).expect(200);
  return { appId, appSecret: res.body.app.appSecret as string };
}

describe('caller checks', () => {
  const owner = createTestWallet();
  const other = createTestWallet();
  let ownerLogin: string;
  let otherLogin: string;

  beforeAll(async () => {
    ownerLogin = await loginWithWallet(app, owner);
    otherLogin = await loginWithWallet(app, other);
  });

  describe('sandbox', () => {
    let appId: string;

    beforeAll(async () => {
      const res = await request(app).post('/api/v1/oauth/sandbox/create').set(bearer(ownerLogin))
        .send({ wallet: owner.address, name: 'Mine' }).expect(200);
      appId = res.body.app.appId;
    });

    it.each(['create', 'token'])('%s needs a login', async (route) => {
      await request(app).post(`/api/v1/oauth/sandbox/${route}`)
        .send({ wallet: owner.address, name: 'x', appId }).expect(401);
    });

    it("refuses a token for someone else's wallet", async () => {
      await request(app).post('/api/v1/oauth/sandbox/token').set(bearer(otherLogin))
        .send({ wallet: owner.address, appId }).expect(403);
    });

    it("refuses a token for someone else's sandbox app", async () => {
      await request(app).post('/api/v1/oauth/sandbox/token').set(bearer(otherLogin))
        .send({ wallet: other.address, appId }).expect(404);
    });

    it("lists the owner's sandbox apps, to the owner only", async () => {
      const mine = await request(app).get('/api/v1/oauth/sandbox/status').set(bearer(ownerLogin))
        .query({ wallet: owner.address }).expect(200);
      expect(mine.body.sandboxApps.map((a: { appId: string }) => a.appId)).toEqual([appId]);
      await request(app).get('/api/v1/oauth/sandbox/status').set(bearer(otherLogin)).query({ wallet: owner.address }).expect(403);
      await request(app).get('/api/v1/oauth/sandbox/status').query({ wallet: owner.address }).expect(401);
    });

    it('still gives the owner a working token', async () => {
      const res = await request(app).post('/api/v1/oauth/sandbox/token').set(bearer(ownerLogin))
        .send({ wallet: owner.address, appId }).expect(200);
      const context = await request(app).get('/api/v1/agent/context').set(bearer(res.body.access_token)).expect(200);
      expect(context.body.walletAddress).toBe(owner.address.toLowerCase());
    });
  });

  describe('grants', () => {
    let registered: { appId: string; appSecret: string };
    let accessToken: string;

    beforeAll(async () => {
      registered = await registerApp(owner);
      ({ accessToken } = await completeOAuthFlow(app, owner, { ...registered, scopes: ['agent:identity:read'], redirectUri: REDIRECT }));
    });

    it('are listed only to the wallet that gave them', async () => {
      const list = () => request(app).get('/api/v1/oauth/permissions').query({ wallet: owner.address });
      await list().expect(401);
      await list().set(bearer(otherLogin)).expect(403);
      const mine = await list().set(bearer(ownerLogin)).expect(200);
      expect(mine.body.permissions.map((p: { appId: string }) => p.appId)).toContain(registered.appId);
      expect(mine.body.permissions.length).toBeGreaterThan(1); // the sandbox grant above
    });

    it('an app sees its own grant and no other', async () => {
      const res = await request(app).get('/api/v1/oauth/permissions').set(bearer(accessToken))
        .query({ wallet: owner.address }).expect(200);
      expect(res.body.permissions.map((p: { appId: string }) => p.appId)).toEqual([registered.appId]);
    });

    it('the app list needs a login for the wallet it is asked about', async () => {
      await request(app).get('/api/v1/oauth/apps').query({ wallet: owner.address }).expect(401);
      await request(app).get('/api/v1/oauth/apps').set(bearer(otherLogin)).query({ wallet: owner.address }).expect(403);
    });

    it('the code in the redirect URL is not itself an access token', async () => {
      const scopes = ['agent:identity:read'];
      const { body } = await request(app).get('/api/v1/oauth/authorize')
        .query({ app_id: registered.appId, scopes: scopes.join(','), redirect_uri: REDIRECT, wallet: owner.address }).expect(200);
      const signature = await signApproveChallenge(owner, { appId: registered.appId, scopes, authorizationId: body.authorizationId });
      const approved = await request(app).post('/api/v1/oauth/approve')
        .send({ authorizationId: body.authorizationId, wallet: owner.address, signature }).expect(200);
      const code = new URL(approved.body.redirectUri).searchParams.get('code')!;

      await request(app).get('/api/v1/agent/context').set(bearer(code)).expect(401);
      const exchange = () => request(app).post('/api/v1/oauth/token')
        .send({ grant_type: 'authorization_code', code, app_id: registered.appId, app_secret: registered.appSecret });
      const token = (await exchange().expect(200)).body.access_token;
      await request(app).get('/api/v1/agent/context').set(bearer(token)).expect(200);
      await exchange().expect(401); // once only
    });
  });

  describe('knowledge bases and confidential grants answer a signed-in caller', () => {
    it('kb/registry', async () => {
      await request(app).get('/api/v1/kb/registry').expect(401);
      await request(app).get('/api/v1/kb/registry').set(bearer(ownerLogin)).timeout(3000).expect(200, { kbRegistries: [] });
    });

    it('confidential grants: add (twice), list, revoke', async () => {
      await request(app).get('/api/v1/oauth/confidential-grants').expect(401);
      const add = () => request(app).post('/api/v1/oauth/confidential-grant').set(bearer(ownerLogin)).timeout(3000).send({ appId: 'app1' });
      await add().expect(200);
      await add().expect(200);
      const list = async (login: string) =>
        (await request(app).get('/api/v1/oauth/confidential-grants').set(bearer(login)).timeout(3000).expect(200)).body.grants;
      expect(await list(ownerLogin)).toEqual([expect.objectContaining({ appId: 'app1', revokedAt: null })]);
      expect(await list(otherLogin)).toEqual([]);
      await request(app).delete('/api/v1/oauth/confidential-grant/app1').set(bearer(ownerLogin)).expect(200);
      expect((await list(ownerLogin))[0].revokedAt).not.toBeNull();
    });
  });

  describe('logging out', () => {
    it('ends the token everywhere', async () => {
      const wallet = createTestWallet();
      const token = await loginWithWallet(app, wallet);
      await request(app).get('/api/v1/kb/registry').set(bearer(token)).expect(200);
      await request(app).post('/api/v1/auth/logout').set(bearer(token)).expect(200);
      await request(app).get('/api/v1/kb/registry').set(bearer(token)).expect(401);
      await request(app).get('/api/v1/auth/api-keys').set(bearer(token)).expect(401);
      await request(app).post('/api/v1/auth/verify').send({ token }).expect(401);
      await request(app).get('/api/v1/orgs').set(bearer(token)).expect(401); // optional-login routes too
    });
  });

  describe('SDK sign-in', () => {
    const signIn = async (wallet: ethers.Wallet, signer = wallet) => {
      const { body } = await request(app).get('/api/v1/sdk/auth/challenge').query({ wallet: wallet.address }).expect(200);
      return request(app).post('/api/v1/sdk/auth/authenticate')
        .send({ wallet: wallet.address, signature: await signer.signMessage(body.challenge) });
    };

    it('refuses a signature from another wallet', async () => {
      expect((await signIn(owner, other)).status).toBe(401);
    });

    it('refuses a wallet with no NFT', async () => {
      expect((await signIn(owner)).status).toBe(403);
    });

    it('says it could not check, rather than "no NFT", when the chain is unreachable', async () => {
      nftMock.mockRejectedValueOnce(new genesisConfigLimits.NFTCheckError());
      expect((await signIn(owner)).status).toBe(503);
    });

    it('gives a holder a key that works, stores only its hash, and can revoke it', async () => {
      nftMock.mockResolvedValueOnce({ isHolder: true, tokenCount: 1, tokenIds: ['1'] });
      const { apiKey } = (await signIn(owner)).body;
      expect(apiKey).toMatch(/^tais_sdk_/);

      const stored = await (global as any).prismaTest.apiKey.findMany({ where: { walletAddress: owner.address.toLowerCase() } });
      expect(stored).toHaveLength(1);
      expect(stored[0].keyHash).toBe(crypto.createHash('sha256').update(apiKey).digest('hex'));

      await request(app).get('/api/v1/sdk/auth/verify').set(bearer(apiKey)).expect(200);
      await request(app).get('/api/v1/sdk/auth/verify').set(bearer(stored[0].keyHash)).expect(401);
      await request(app).delete('/api/v1/sdk/auth/revoke').set(bearer(apiKey)).expect(200);
      await request(app).get('/api/v1/sdk/auth/verify').set(bearer(apiKey)).expect(401);
    });
  });
});
