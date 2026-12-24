require('dotenv').config()
const express = require('express')
const cors = require('cors')
const bcrypt = require('bcryptjs')
const jwt = require('jsonwebtoken')
const { createClient } = require('@supabase/supabase-js')
const swaggerUi = require('swagger-ui-express')
const swaggerJsdoc = require('swagger-jsdoc')

const app = express()
const PORT = process.env.PORT || 3001

// Khóa ký thẻ đăng nhập phải do bạn đặt. Không có khóa mặc định: ai đọc mã nguồn cũng làm giả được thẻ.
// Thiếu khóa thì đăng ký/đăng nhập tạm tắt, còn chơi và bảng điểm vẫn chạy.
const RAW_SECRET = process.env.JWT_SECRET || ''
const JWT_SECRET = RAW_SECRET.length >= 24 && RAW_SECRET !== 'default-secret' ? RAW_SECRET : null
if (!JWT_SECRET) console.warn('JWT_SECRET chưa đặt hoặc ngắn hơn 24 ký tự: đăng nhập đang tắt')
const JWT_ALG = 'HS256'
const MAX_SCORE = 100000

// Supabase client
const supabase = createClient(
    process.env.SUPABASE_URL,
    // khóa service chỉ để ở biến môi trường của backend, cần có khi bật supabase/harden_policies.sql
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY
)

// Middleware
app.disable('x-powered-by')
app.set('trust proxy', 1)
const ALLOWED = (process.env.CORS_ORIGIN || '').split(',').map((x) => x.trim()).filter(Boolean)
app.use(cors(ALLOWED.length ? { origin: ALLOWED } : {}))
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
    next()
})
app.use(express.json({ limit: '10kb' }))

// Giới hạn số lần gọi theo địa chỉ mạng, giữ trong bộ nhớ nên không cần thêm thư viện.
function rateLimit(max, windowMs) {
    const hits = new Map()
    return (req, res, next) => {
        const now = Date.now()
        if (hits.size > 5000) for (const [k, v] of hits) if (now > v.until) hits.delete(k)
        const key = req.ip || '?'
        let h = hits.get(key)
        if (!h || now > h.until) { h = { n: 0, until: now + windowMs }; hits.set(key, h) }
        if (++h.n > max) {
            res.setHeader('Retry-After', Math.ceil((h.until - now) / 1000))
            return res.status(429).json({ error: 'Too many requests, please try again later' })
        }
        next()
    }
}
const authLimit = rateLimit(Number(process.env.AUTH_LIMIT) || 15, 10 * 60 * 1000)
const scoreLimit = rateLimit(Number(process.env.SCORE_LIMIT) || 60, 60 * 1000)

function needSecret(req, res, next) {
    if (!JWT_SECRET) return res.status(503).json({ error: 'Login is not available right now' })
    next()
}

// ─── Swagger Setup ───────────────────────────────────────────────────────────

const swaggerSpec = swaggerJsdoc({
    definition: {
        openapi: '3.0.0',
        info: {
            title: 'Flappy Bird API',
            version: '1.0.0',
            description: 'Backend API for Flappy Bird — scores, leaderboard, and player authentication',
        },
        servers: [{ url: `http://localhost:${PORT}` }],
        components: {
            securitySchemes: {
                bearerAuth: {
                    type: 'http',
                    scheme: 'bearer',
                    bearerFormat: 'JWT',
                },
            },
            schemas: {
                Player: {
                    type: 'object',
                    properties: {
                        id: { type: 'integer' },
                        username: { type: 'string' },
                        is_online: { type: 'boolean' },
                        last_login: { type: 'string', format: 'date-time', nullable: true },
                        last_logout: { type: 'string', format: 'date-time', nullable: true },
                        created_at: { type: 'string', format: 'date-time' },
                    },
                },
                Score: {
                    type: 'object',
                    properties: {
                        id: { type: 'integer' },
                        player_name: { type: 'string' },
                        score: { type: 'integer' },
                        user_id: { type: 'integer', nullable: true },
                        created_at: { type: 'string', format: 'date-time' },
                    },
                },
                LeaderboardEntry: {
                    type: 'object',
                    properties: {
                        player_name: { type: 'string' },
                        score: { type: 'integer' },
                        created_at: { type: 'string', format: 'date-time' },
                    },
                },
            },
        },
    },
    apis: [__filename],
})

// trang tài liệu API chỉ mở khi chạy trên máy lập trình viên
if (process.env.NODE_ENV !== 'production') app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
    customCss: '.swagger-ui .topbar { display: none }',
    customSiteTitle: 'Flappy Bird API Docs',
}))

// ─── Auth Middleware ─────────────────────────────────────────────────────────

function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization']
    const token = authHeader && authHeader.split(' ')[1]
    if (!token) return res.status(401).json({ error: 'Token required' })
    if (!JWT_SECRET) return res.status(503).json({ error: 'Login is not available right now' })

    jwt.verify(token, JWT_SECRET, { algorithms: [JWT_ALG] }, (err, payload) => {
        if (err) return res.status(403).json({ error: 'Invalid or expired token' })
        req.user = payload
        next()
    })
}

function optionalAuth(req, res, next) {
    const authHeader = req.headers['authorization']
    const token = authHeader && authHeader.split(' ')[1]
    if (token && JWT_SECRET) {
        jwt.verify(token, JWT_SECRET, { algorithms: [JWT_ALG] }, (err, payload) => {
            if (!err) req.user = payload
        })
    }
    next()
}

// ─── Auth Routes ─────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/auth/register:
 *   post:
 *     tags: [Auth]
 *     summary: Register a new player
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [username, password]
 *             properties:
 *               username:
 *                 type: string
 *                 minLength: 2
 *                 maxLength: 20
 *               password:
 *                 type: string
 *                 minLength: 8
 *     responses:
 *       201:
 *         description: Player registered successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 player: { $ref: '#/components/schemas/Player' }
 *                 token: { type: string }
 *       400:
 *         description: Validation error
 *       409:
 *         description: Username already taken
 */
app.post('/api/auth/register', authLimit, needSecret, async (req, res) => {
    try {
        const { username, password } = req.body || {}

        if (!username || typeof username !== 'string' || username.trim().length < 2 || username.trim().length > 20) {
            return res.status(400).json({ error: 'Username must be 2-20 characters' })
        }
        if (!password || typeof password !== 'string' || password.length < 8 || password.length > 72) {
            return res.status(400).json({ error: 'Password must be 8-72 characters' })
        }

        const cleanUsername = username.trim()
        const passwordHash = await bcrypt.hash(password, 10)

        const { data, error } = await supabase
            .from('players')
            .insert({ username: cleanUsername, password_hash: passwordHash })
            .select('id, username, is_online, last_login, last_logout, created_at')
            .single()

        if (error) {
            if (error.code === '23505') {
                return res.status(409).json({ error: 'Username already taken' })
            }
            console.error('Register error:', error)
            return res.status(500).json({ error: 'Failed to register' })
        }

        const token = jwt.sign({ id: data.id, username: data.username }, JWT_SECRET, { expiresIn: '7d', algorithm: JWT_ALG })

        res.status(201).json({ message: 'Registered successfully', player: data, token })
    } catch (err) {
        console.error('Register error:', err)
        res.status(500).json({ error: 'Internal server error' })
    }
})

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     tags: [Auth]
 *     summary: Login a player
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [username, password]
 *             properties:
 *               username: { type: string }
 *               password: { type: string }
 *     responses:
 *       200:
 *         description: Login successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 player: { $ref: '#/components/schemas/Player' }
 *                 token: { type: string }
 *       401:
 *         description: Invalid credentials
 */
app.post('/api/auth/login', authLimit, needSecret, async (req, res) => {
    try {
        const { username, password } = req.body || {}

        if (typeof username !== 'string' || typeof password !== 'string' || !username || !password || password.length > 200) {
            return res.status(400).json({ error: 'Username and password required' })
        }

        const { data: player, error } = await supabase
            .from('players')
            .select('*')
            .eq('username', username.trim())
            .single()

        if (error || !player) {
            return res.status(401).json({ error: 'Invalid username or password' })
        }

        const validPassword = await bcrypt.compare(password, player.password_hash)
        if (!validPassword) {
            return res.status(401).json({ error: 'Invalid username or password' })
        }

        // Update online status
        await supabase
            .from('players')
            .update({ is_online: true, last_login: new Date().toISOString() })
            .eq('id', player.id)

        const token = jwt.sign({ id: player.id, username: player.username }, JWT_SECRET, { expiresIn: '7d', algorithm: JWT_ALG })

        const { password_hash, ...safePlayer } = player
        safePlayer.is_online = true
        safePlayer.last_login = new Date().toISOString()

        res.json({ message: 'Login successful', player: safePlayer, token })
    } catch (err) {
        console.error('Login error:', err)
        res.status(500).json({ error: 'Internal server error' })
    }
})

/**
 * @swagger
 * /api/auth/logout:
 *   post:
 *     tags: [Auth]
 *     summary: Logout a player
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Logged out
 *       401:
 *         description: Token required
 */
app.post('/api/auth/logout', authenticateToken, async (req, res) => {
    try {
        console.log('Logout request for user:', req.user.username)
        await supabase
            .from('players')
            .update({ is_online: false, last_logout: new Date().toISOString() })
            .eq('id', req.user.id)

        res.json({ message: 'Logged out successfully' })
    } catch (err) {
        console.error('Logout error:', err)
        res.status(500).json({ error: 'Internal server error' })
    }
})

/**
 * @swagger
 * /api/auth/me:
 *   get:
 *     tags: [Auth]
 *     summary: Get current player profile
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Player profile
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Player'
 *       401:
 *         description: Token required
 */
app.get('/api/auth/me', authenticateToken, async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('players')
            .select('id, username, is_online, last_login, last_logout, created_at')
            .eq('id', req.user.id)
            .single()

        if (error || !data) {
            return res.status(404).json({ error: 'Player not found' })
        }

        res.json(data)
    } catch (err) {
        console.error('Profile error:', err)
        res.status(500).json({ error: 'Internal server error' })
    }
})

// ─── Score Routes ────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/scores:
 *   post:
 *     tags: [Scores]
 *     summary: Submit a score
 *     description: Submit a game score. If authenticated, the score is linked to the player.
 *     security:
 *       - bearerAuth: []
 *       - {}
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [score]
 *             properties:
 *               player_name:
 *                 type: string
 *                 description: Display name (used if not authenticated)
 *               score:
 *                 type: integer
 *                 minimum: 0
 *     responses:
 *       200:
 *         description: Score saved
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Score'
 *       400:
 *         description: Invalid score
 */
app.post('/api/scores', scoreLimit, optionalAuth, async (req, res) => {
    try {
        const { player_name, score } = req.body || {}

        if (!Number.isInteger(score) || score < 0 || score > MAX_SCORE) {
            return res.status(400).json({ error: 'Invalid score' })
        }

        const insertData = { score }

        // If authenticated, use the player's username and link user_id
        if (req.user) {
            insertData.player_name = req.user.username
            insertData.user_id = req.user.id
        } else {
            insertData.player_name =
                typeof player_name === 'string' && player_name.trim()
                    ? player_name.trim().slice(0, 20)
                    : 'Anonymous'
        }

        const { data, error } = await supabase
            .from('scores')
            .insert(insertData)
            .select()
            .single()

        if (error) {
            console.error('Supabase insert error:', error)
            return res.status(500).json({ error: 'Failed to save score' })
        }

        res.json(data)
    } catch (err) {
        console.error('Score submission error:', err)
        res.status(500).json({ error: 'Internal server error' })
    }
})

/**
 * @swagger
 * /api/leaderboard:
 *   get:
 *     tags: [Scores]
 *     summary: Get top 10 scores
 *     responses:
 *       200:
 *         description: Leaderboard
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/LeaderboardEntry'
 */
app.get('/api/leaderboard', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('scores')
            .select('player_name, score, created_at')
            .order('score', { ascending: false })
            .limit(10)

        if (error) {
            console.error('Supabase fetch error:', error)
            return res.status(500).json({ error: 'Failed to fetch leaderboard' })
        }

        res.json(data)
    } catch (err) {
        console.error('Leaderboard fetch error:', err)
        res.status(500).json({ error: 'Internal server error' })
    }
})

// ─── Start Server ────────────────────────────────────────────────────────────

if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`Backend server running on http://localhost:${PORT}`)
        console.log(`Swagger docs at http://localhost:${PORT}/api-docs`)
    })
}

module.exports = app
