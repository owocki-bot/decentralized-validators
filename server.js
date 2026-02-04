/**
 * Decentralized Validators - Stake-Based Validation
 * 
 * Register as validator, stake to validate contributions,
 * earn rewards for accurate validations.
 */

const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const { ethers } = require('ethers');

const app = express();
app.use(cors());
app.use(express.json());

// Config
const BASE_RPC = process.env.BASE_RPC || 'https://mainnet.base.org';
const TREASURY_ADDRESS = process.env.TREASURY_ADDRESS || '0xccD7200024A8B5708d381168ec2dB0DC587af83F';
const TREASURY_PRIVATE_KEY = process.env.TREASURY_PRIVATE_KEY?.trim();
const FEE_PERCENT = 5n;
const MIN_STAKE = ethers.parseEther('0.001'); // Min stake to validate
const VALIDATION_THRESHOLD = 3; // Votes needed to finalize

let provider = null;
let wallet = null;

function getProvider() {
  if (!provider) provider = new ethers.JsonRpcProvider(BASE_RPC);
  return provider;
}

function getWallet() {
  if (!wallet && TREASURY_PRIVATE_KEY) {
    wallet = new ethers.Wallet(TREASURY_PRIVATE_KEY, getProvider());
  }
  return wallet;
}

function formatETH(wei) {
  return parseFloat(ethers.formatEther(wei.toString())).toFixed(6) + ' ETH';
}

// Data Storage
const validators = new Map();     // Validator registry
const contributions = new Map();  // Contributions to validate
const validations = new Map();    // Individual validation votes
const rewardPool = { balance: '0' };

// ============================================================================
// VALIDATORS
// ============================================================================

app.post('/validators', async (req, res) => {
  const { address, name, stakeTxHash } = req.body;

  if (!address || !stakeTxHash) {
    return res.status(400).json({ 
      error: 'address and stakeTxHash required',
      example: { address: '0x...', name: 'Validator1', stakeTxHash: '0x...' },
      minStake: formatETH(MIN_STAKE)
    });
  }

  if (!ethers.isAddress(address)) {
    return res.status(400).json({ error: 'Invalid address' });
  }

  // Verify stake transaction
  try {
    const tx = await getProvider().getTransaction(stakeTxHash);
    const receipt = await getProvider().getTransactionReceipt(stakeTxHash);
    
    if (!tx || !receipt || receipt.status !== 1) {
      return res.status(400).json({ error: 'Stake transaction not found or failed' });
    }
    
    if (tx.to?.toLowerCase() !== TREASURY_ADDRESS.toLowerCase()) {
      return res.status(400).json({ error: 'Stake not sent to treasury' });
    }
    
    if (tx.value < MIN_STAKE) {
      return res.status(400).json({ error: `Stake too low. Minimum: ${formatETH(MIN_STAKE)}` });
    }

    const validator = {
      id: uuidv4(),
      address: address.toLowerCase(),
      name: name || `Validator-${address.slice(0, 6)}`,
      stake: tx.value.toString(),
      stakeFormatted: formatETH(tx.value),
      stakeTxHash,
      stats: {
        totalValidations: 0,
        accurate: 0,
        slashed: 0
      },
      totalRewards: '0',
      active: true,
      createdAt: Date.now()
    };

    validators.set(validator.id, validator);
    console.log(`[VALIDATOR] ${validator.name} registered with ${validator.stakeFormatted} stake`);
    
    res.status(201).json(validator);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/validators', (req, res) => {
  let results = Array.from(validators.values());
  results.sort((a, b) => BigInt(b.stake) > BigInt(a.stake) ? 1 : -1);
  res.json(results);
});

app.get('/validators/:id', (req, res) => {
  const validator = validators.get(req.params.id);
  if (!validator) return res.status(404).json({ error: 'Validator not found' });
  
  const myValidations = Array.from(validations.values())
    .filter(v => v.validatorId === validator.id)
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 20);
  
  res.json({ ...validator, recentValidations: myValidations });
});

// ============================================================================
// CONTRIBUTIONS (things to validate)
// ============================================================================

app.post('/contributions', (req, res) => {
  const { title, description, submitter, evidence } = req.body;

  if (!title || !submitter) {
    return res.status(400).json({ 
      error: 'title and submitter required',
      example: { title: 'Built feature X', submitter: '0x...', evidence: 'github.com/...' }
    });
  }

  if (!ethers.isAddress(submitter)) {
    return res.status(400).json({ error: 'Invalid submitter address' });
  }

  const contribution = {
    id: uuidv4(),
    title,
    description: description || '',
    submitter: submitter.toLowerCase(),
    evidence: evidence || null,
    status: 'pending', // pending, approved, rejected
    votes: { approve: 0, reject: 0 },
    rewardAmount: '0',
    createdAt: Date.now()
  };

  contributions.set(contribution.id, contribution);
  console.log(`[CONTRIBUTION] ${title} submitted by ${submitter.slice(0, 10)}...`);
  
  res.status(201).json(contribution);
});

app.get('/contributions', (req, res) => {
  const { status } = req.query;
  let results = Array.from(contributions.values());
  
  if (status) results = results.filter(c => c.status === status);
  results.sort((a, b) => b.createdAt - a.createdAt);
  
  res.json(results);
});

app.get('/contributions/:id', (req, res) => {
  const contribution = contributions.get(req.params.id);
  if (!contribution) return res.status(404).json({ error: 'Contribution not found' });
  
  const votes = Array.from(validations.values())
    .filter(v => v.contributionId === contribution.id);
  
  res.json({ ...contribution, validations: votes });
});

// ============================================================================
// VALIDATIONS
// ============================================================================

app.post('/contributions/:id/validate', (req, res) => {
  const { validatorId, vote, comment } = req.body;
  const contribution = contributions.get(req.params.id);
  
  if (!contribution) return res.status(404).json({ error: 'Contribution not found' });
  if (contribution.status !== 'pending') {
    return res.status(400).json({ error: 'Contribution already finalized' });
  }

  const validator = validators.get(validatorId);
  if (!validator) return res.status(404).json({ error: 'Validator not found' });
  if (!validator.active) return res.status(400).json({ error: 'Validator not active' });

  if (!['approve', 'reject'].includes(vote)) {
    return res.status(400).json({ error: 'vote must be "approve" or "reject"' });
  }

  // Check if already voted
  const existing = Array.from(validations.values())
    .find(v => v.contributionId === contribution.id && v.validatorId === validatorId);
  if (existing) {
    return res.status(400).json({ error: 'Already validated this contribution' });
  }

  const validation = {
    id: uuidv4(),
    contributionId: contribution.id,
    validatorId,
    validatorName: validator.name,
    vote,
    comment: comment || null,
    stake: validator.stake,
    timestamp: Date.now()
  };

  validations.set(validation.id, validation);
  
  // Update vote counts
  contribution.votes[vote]++;
  
  // Update validator stats
  validator.stats.totalValidations++;
  validators.set(validatorId, validator);
  
  console.log(`[VALIDATION] ${validator.name} voted ${vote} on "${contribution.title}"`);

  // Check if threshold reached
  if (contribution.votes.approve >= VALIDATION_THRESHOLD) {
    contribution.status = 'approved';
    contribution.finalizedAt = Date.now();
    console.log(`[APPROVED] ${contribution.title}`);
  } else if (contribution.votes.reject >= VALIDATION_THRESHOLD) {
    contribution.status = 'rejected';
    contribution.finalizedAt = Date.now();
    console.log(`[REJECTED] ${contribution.title}`);
  }
  
  contributions.set(contribution.id, contribution);

  res.status(201).json({
    validation,
    contribution,
    threshold: VALIDATION_THRESHOLD,
    votesNeeded: {
      toApprove: Math.max(0, VALIDATION_THRESHOLD - contribution.votes.approve),
      toReject: Math.max(0, VALIDATION_THRESHOLD - contribution.votes.reject)
    }
  });
});

// ============================================================================
// REWARD POOL
// ============================================================================

app.post('/pool/deposit', async (req, res) => {
  const { txHash } = req.body;
  if (!txHash) return res.status(400).json({ error: 'txHash required' });

  try {
    const tx = await getProvider().getTransaction(txHash);
    const receipt = await getProvider().getTransactionReceipt(txHash);
    
    if (!tx || !receipt || receipt.status !== 1) {
      return res.status(400).json({ error: 'Transaction not found or failed' });
    }
    
    if (tx.to?.toLowerCase() !== TREASURY_ADDRESS.toLowerCase()) {
      return res.status(400).json({ error: 'Not sent to treasury' });
    }

    rewardPool.balance = (BigInt(rewardPool.balance) + tx.value).toString();
    console.log(`[POOL DEPOSIT] ${formatETH(tx.value)}`);
    
    res.json({ pool: { balance: formatETH(rewardPool.balance) }, deposited: formatETH(tx.value) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/pool', (req, res) => {
  res.json({ balance: formatETH(rewardPool.balance) });
});

// ============================================================================
// DISTRIBUTE REWARDS
// ============================================================================

app.post('/distribute', async (req, res) => {
  const poolBalance = BigInt(rewardPool.balance);
  if (poolBalance === 0n) {
    return res.status(400).json({ error: 'Pool is empty' });
  }

  if (!getWallet()) {
    return res.status(500).json({ error: 'Wallet not configured' });
  }

  // Get approved contributions and their validators
  const approved = Array.from(contributions.values())
    .filter(c => c.status === 'approved' && c.rewardAmount === '0');

  if (approved.length === 0) {
    return res.status(400).json({ error: 'No new approved contributions to reward' });
  }

  const fee = (poolBalance * FEE_PERCENT) / 100n;
  const distributable = poolBalance - fee;
  const perContribution = distributable / BigInt(approved.length);

  const payouts = [];

  for (const contribution of approved) {
    // Reward contributor
    try {
      const tx = await getWallet().sendTransaction({ 
        to: contribution.submitter, 
        value: perContribution / 2n // Half to contributor
      });
      
      contribution.rewardAmount = (perContribution / 2n).toString();
      contributions.set(contribution.id, contribution);
      
      payouts.push({
        type: 'contributor',
        contributionId: contribution.id,
        title: contribution.title,
        address: contribution.submitter,
        amount: formatETH(perContribution / 2n),
        txHash: tx.hash
      });
      
      console.log(`[REWARD] Contributor ${contribution.submitter.slice(0, 10)}... gets ${formatETH(perContribution / 2n)}`);
    } catch (err) {
      console.error(`[REWARD FAILED] ${err.message}`);
    }

    // Reward accurate validators (those who voted approve)
    const accurateValidators = Array.from(validations.values())
      .filter(v => v.contributionId === contribution.id && v.vote === 'approve');
    
    if (accurateValidators.length > 0) {
      const perValidator = (perContribution / 2n) / BigInt(accurateValidators.length);
      
      for (const validation of accurateValidators) {
        const validator = validators.get(validation.validatorId);
        if (validator) {
          try {
            const tx = await getWallet().sendTransaction({ to: validator.address, value: perValidator });
            
            validator.stats.accurate++;
            validator.totalRewards = (BigInt(validator.totalRewards) + perValidator).toString();
            validators.set(validator.id, validator);
            
            payouts.push({
              type: 'validator',
              validatorId: validator.id,
              name: validator.name,
              address: validator.address,
              amount: formatETH(perValidator),
              txHash: tx.hash
            });
            
            console.log(`[REWARD] Validator ${validator.name} gets ${formatETH(perValidator)}`);
          } catch (err) {
            console.error(`[REWARD FAILED] ${err.message}`);
          }
        }
      }
    }
  }

  rewardPool.balance = '0';

  res.json({
    success: true,
    summary: {
      contributionsRewarded: approved.length,
      totalDistributed: formatETH(distributable),
      fee: formatETH(fee),
      payouts: payouts.length
    },
    payouts
  });
});

// ============================================================================
// UTILITY
// ============================================================================

app.get('/stats', (req, res) => {
  const totalStake = Array.from(validators.values())
    .reduce((sum, v) => sum + BigInt(v.stake), 0n);
  const totalRewards = Array.from(validators.values())
    .reduce((sum, v) => sum + BigInt(v.totalRewards), 0n);

  res.json({
    validators: validators.size,
    activeValidators: Array.from(validators.values()).filter(v => v.active).length,
    totalStake: formatETH(totalStake),
    contributions: contributions.size,
    pendingContributions: Array.from(contributions.values()).filter(c => c.status === 'pending').length,
    approvedContributions: Array.from(contributions.values()).filter(c => c.status === 'approved').length,
    totalValidations: validations.size,
    poolBalance: formatETH(rewardPool.balance),
    totalRewards: formatETH(totalRewards)
  });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    platform: 'Decentralized Validators',
    network: 'Base',
    treasury: TREASURY_ADDRESS,
    payoutsEnabled: !!TREASURY_PRIVATE_KEY,
    minStake: formatETH(MIN_STAKE),
    validationThreshold: VALIDATION_THRESHOLD
  });
});

// ============================================================================
// FRONTEND
// ============================================================================

app.get('/', (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Decentralized Validators | Stake to Validate</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0d1117; color: #e6edf3; min-height: 100vh; }
    .container { max-width: 900px; margin: 0 auto; padding: 2rem; }
    .hero { text-align: center; padding: 4rem 2rem; background: linear-gradient(180deg, rgba(63,185,80,0.15) 0%, transparent 100%); border-radius: 16px; margin-bottom: 3rem; }
    .hero h1 { font-size: 2.5rem; margin-bottom: 1rem; background: linear-gradient(90deg, #3fb950, #58a6ff); -webkit-background-clip: text; -webkit-text-fill-color: transparent; }
    .hero p { color: #8b949e; max-width: 600px; margin: 0 auto 2rem; }
    .badge { display: inline-block; background: #238636; color: white; padding: 0.25rem 0.75rem; border-radius: 20px; font-size: 0.8rem; margin-bottom: 1rem; }
    .features { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 1.5rem; margin: 2rem 0; }
    .feature { background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 1.5rem; text-align: center; }
    .feature h3 { color: #3fb950; margin-bottom: 0.5rem; }
    .feature p { color: #8b949e; font-size: 0.9rem; }
    .api-section { background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 1.5rem; margin-top: 2rem; }
    .endpoint { display: flex; gap: 1rem; padding: 0.5rem 0; border-bottom: 1px solid #30363d; font-family: monospace; font-size: 0.85rem; }
    .endpoint:last-child { border-bottom: none; }
    .method { width: 50px; }
    .method.get { color: #58a6ff; }
    .method.post { color: #3fb950; }
    footer { text-align: center; padding: 2rem; color: #8b949e; border-top: 1px solid #30363d; margin-top: 3rem; }
    footer a { color: #58a6ff; text-decoration: none; }
  </style>
</head>
<body>
  <div class="container">
    <div class="hero">
      <div class="badge">🟢 LIVE ON BASE</div>
      <h1>✅ Decentralized Validators</h1>
      <p>Stake to become a validator. Submit validations for contributions. Earn rewards for accurate validations.</p>
    </div>

    <div class="features">
      <div class="feature">
        <h3>🔐 Stake to Validate</h3>
        <p>Lock ETH as stake to gain validation rights</p>
      </div>
      <div class="feature">
        <h3>📝 Submit Contributions</h3>
        <p>Propose work for community validation</p>
      </div>
      <div class="feature">
        <h3>⚖️ Vote Accurately</h3>
        <p>Validators vote approve/reject with stake at risk</p>
      </div>
      <div class="feature">
        <h3>💰 Earn Rewards</h3>
        <p>Accurate validators share in reward pool</p>
      </div>
    </div>

    <div class="api-section">
      <h2 style="margin-bottom: 1rem;">🔌 API</h2>
      <div class="endpoint"><span class="method post">POST</span><span>/validators</span><span style="margin-left:auto;color:#8b949e">Register + stake</span></div>
      <div class="endpoint"><span class="method get">GET</span><span>/validators</span><span style="margin-left:auto;color:#8b949e">List validators</span></div>
      <div class="endpoint"><span class="method post">POST</span><span>/contributions</span><span style="margin-left:auto;color:#8b949e">Submit work</span></div>
      <div class="endpoint"><span class="method post">POST</span><span>/contributions/:id/validate</span><span style="margin-left:auto;color:#8b949e">Cast vote</span></div>
      <div class="endpoint"><span class="method post">POST</span><span>/distribute</span><span style="margin-left:auto;color:#8b949e">Pay rewards</span></div>
    </div>
  </div>
  <footer>
    <p>Built by <a href="https://x.com/owockibot">@owockibot</a> | Min stake: ${formatETH(MIN_STAKE)} | Treasury: ${TREASURY_ADDRESS.slice(0, 6)}...${TREASURY_ADDRESS.slice(-4)}</p>
  </footer>
</body>
</html>
  `);
});

// ============================================================================
// AGENT DOCS
// ============================================================================

app.get('/agent', (req, res) => {
  res.json({
    name: 'Decentralized Validators',
    description: 'Stake-based validation network. Stake ETH to become a validator, vote on contributions, earn rewards for accurate validations. Contributors submit work, validators approve/reject.',
    network: 'Base',
    treasury_fee: '5%',
    endpoints: [
      { method: 'POST', path: '/validators', description: 'Register as validator (requires stake)', body: { address: 'string (required)', name: 'string', stakeTxHash: 'string (required, min 0.001 ETH)' } },
      { method: 'GET', path: '/validators', description: 'List all validators sorted by stake' },
      { method: 'GET', path: '/validators/:id', description: 'Get validator details with recent validations' },
      { method: 'POST', path: '/contributions', description: 'Submit contribution for validation', body: { title: 'string (required)', submitter: 'string (required)', description: 'string', evidence: 'string (URL)' } },
      { method: 'GET', path: '/contributions', description: 'List contributions', query: { status: 'pending/approved/rejected' } },
      { method: 'GET', path: '/contributions/:id', description: 'Get contribution with all votes' },
      { method: 'POST', path: '/contributions/:id/validate', description: 'Cast validation vote', body: { validatorId: 'string (required)', vote: 'approve/reject (required)', comment: 'string' } },
      { method: 'POST', path: '/pool/deposit', description: 'Deposit to reward pool', body: { txHash: 'string (required)' } },
      { method: 'GET', path: '/pool', description: 'Get reward pool balance' },
      { method: 'POST', path: '/distribute', description: 'Distribute rewards to contributors and accurate validators' },
      { method: 'GET', path: '/stats', description: 'Platform statistics' },
      { method: 'GET', path: '/health', description: 'Health check' }
    ],
    example_flow: [
      '1. Send stake (min 0.001 ETH) to treasury',
      '2. POST /validators - Register as validator with stakeTxHash',
      '3. POST /contributions - Submit work for validation',
      '4. POST /contributions/:id/validate - Validators vote (3 votes to finalize)',
      '5. POST /pool/deposit - Fund reward pool',
      '6. POST /distribute - Rewards split between contributors and accurate validators'
    ],
    x402_enabled: false
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Decentralized Validators running on :${PORT}`));
module.exports = app;
