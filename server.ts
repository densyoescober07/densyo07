import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { db } from './src/db/index.ts';
import { users, categories, products, transactions, transactionItems, shifts, gdprConsents, auditLogs, customers } from './src/db/schema.ts';
import { eq, desc, sql, and, inArray, gte, lte, like, or } from 'drizzle-orm';
import { getOrCreateUser } from './src/db/users.ts';
import { requireAuth, AuthRequest } from './src/middleware/auth.ts';

async function startServer() {
  // Ensure DB exists first before app initialization
  const dbName = process.env.SQL_DB_NAME || 'pos_db';
  try {
    const mysql = await import('mysql2/promise');
    const tempConnection = await mysql.default.createConnection({
      host: process.env.SQL_HOST || '127.0.0.1',
      user: process.env.SQL_USER || 'root',
      password: process.env.SQL_PASSWORD || '',
      port: Number(process.env.SQL_PORT) || 3306,
    });
    await tempConnection.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\`;`);
    await tempConnection.end();
    console.log(`Database "${dbName}" verified/created successfully.`);
  } catch (err) {
    console.warn('Could not automatically verify/create MySQL database:', err);
  }

  const app = express();
  const PORT = process.env.PORT || 3000;

  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));

  // Ensure DB columns & tables exist
  try {
    // 1. users
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        uid VARCHAR(255) NOT NULL UNIQUE,
        email VARCHAR(255) NOT NULL,
        name VARCHAR(255) NOT NULL,
        role VARCHAR(50) NOT NULL DEFAULT 'cashier',
        pin VARCHAR(10) DEFAULT '1234',
        avatar_url TEXT,
        password_hash TEXT,
        is_active BOOLEAN NOT NULL DEFAULT true,
        require_password_change BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 2. categories
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS categories (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL UNIQUE,
        color VARCHAR(100) DEFAULT 'bg-slate-100 text-slate-800',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 3. products
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS products (
        id INT AUTO_INCREMENT PRIMARY KEY,
        sku VARCHAR(100) NOT NULL UNIQUE,
        barcode VARCHAR(100),
        name VARCHAR(255) NOT NULL,
        category_id INT,
        price INT NOT NULL,
        cost INT NOT NULL DEFAULT 0,
        stock INT NOT NULL DEFAULT 0,
        min_stock INT NOT NULL DEFAULT 5,
        image_url TEXT,
        description TEXT,
        modifiers TEXT,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (category_id) REFERENCES categories(id)
      );
    `);

    // Alter image_url to LONGTEXT to support large base64 data URLs
    try {
      await db.execute(sql`ALTER TABLE products MODIFY COLUMN \`image_url\` LONGTEXT;`);
      console.log('Altered products.image_url column to LONGTEXT');
    } catch (err) {
      console.warn('Could not alter products.image_url column (it might already be altered):', err);
    }

    // 4. Ensure Customers table exists
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS customers (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255),
        phone VARCHAR(50),
        loyalty_points INT NOT NULL DEFAULT 0,
        total_spent_cents INT NOT NULL DEFAULT 0,
        orders_count INT NOT NULL DEFAULT 0,
        tier VARCHAR(50) NOT NULL DEFAULT 'Bronze',
        notes TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      );
    `);

    // 5. transactions
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS transactions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        transaction_code VARCHAR(100) NOT NULL UNIQUE,
        cashier_uid VARCHAR(255) NOT NULL,
        cashier_name VARCHAR(255),
        customer_id INT,
        customer_name VARCHAR(255) DEFAULT 'Walk-in Customer',
        customer_email VARCHAR(255),
        loyalty_points_earned INT DEFAULT 0,
        loyalty_points_redeemed INT DEFAULT 0,
        subtotal INT NOT NULL,
        tax_amount INT NOT NULL,
        discount_amount INT NOT NULL DEFAULT 0,
        total_amount INT NOT NULL,
        payment_method VARCHAR(50) NOT NULL,
        payment_details TEXT,
        status VARCHAR(50) NOT NULL DEFAULT 'completed',
        is_offline_synced BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (customer_id) REFERENCES customers(id)
      );
    `);

    // 6. transaction_items
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS transaction_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        transaction_id INT,
        product_id INT,
        product_name VARCHAR(255) NOT NULL,
        quantity INT NOT NULL,
        unit_price INT NOT NULL,
        total_price INT NOT NULL,
        selected_modifiers TEXT,
        notes TEXT,
        FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE CASCADE,
        FOREIGN KEY (product_id) REFERENCES products(id)
      );
    `);

    // 7. shifts
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS shifts (
        id INT AUTO_INCREMENT PRIMARY KEY,
        cashier_uid VARCHAR(255) NOT NULL,
        cashier_name VARCHAR(255) NOT NULL,
        start_amount INT NOT NULL,
        end_amount INT,
        expected_amount INT,
        status VARCHAR(50) NOT NULL DEFAULT 'open',
        opened_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        closed_at TIMESTAMP NULL,
        notes TEXT
      );
    `);

    // 8. gdpr_consents
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS gdpr_consents (
        id INT AUTO_INCREMENT PRIMARY KEY,
        customer_email VARCHAR(255) NOT NULL,
        marketing_consent BOOLEAN NOT NULL DEFAULT false,
        data_retention_consent BOOLEAN NOT NULL DEFAULT true,
        granted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        ip_address VARCHAR(50)
      );
    `);

    // 9. audit_logs
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        actor_uid VARCHAR(255) NOT NULL,
        actor_email VARCHAR(255) NOT NULL,
        action VARCHAR(100) NOT NULL,
        details TEXT NOT NULL,
        ip_address VARCHAR(50),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 10. store_settings
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS store_settings (
        \`key\` VARCHAR(255) PRIMARY KEY,
        \`value\` TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      );
    `);
    
    // Migrate: Ensure require_password_change exists on users table
    try {
      await db.execute(sql`ALTER TABLE users ADD COLUMN require_password_change BOOLEAN NOT NULL DEFAULT FALSE;`);
    } catch (e) {
      // Column probably already exists, which is expected on subsequent runs
    }

    // Seed initial sample categories & products if empty
    const existingCats = await db.select().from(categories).limit(1);
    if (existingCats.length === 0) {
      console.log('Seeding sample categories and products...');
      
      const res1 = await db.insert(categories).values({
        name: 'Beverages',
        color: 'bg-blue-100 text-blue-800',
      });
      const cat1Id = (res1 as any)[0].insertId;

      const res2 = await db.insert(categories).values({
        name: 'Food',
        color: 'bg-emerald-100 text-emerald-800',
      });
      const cat2Id = (res2 as any)[0].insertId;

      const res3 = await db.insert(categories).values({
        name: 'Desserts',
        color: 'bg-amber-100 text-amber-800',
      });
      const cat3Id = (res3 as any)[0].insertId;

      await db.insert(products).values([
        {
          sku: 'BEV-001',
          name: 'Espresso',
          categoryId: cat1Id,
          price: 350,
          cost: 50,
          stock: 100,
          minStock: 10,
          description: 'Rich, concentrated coffee shot.',
        },
        {
          sku: 'BEV-002',
          name: 'Iced Latte',
          categoryId: cat1Id,
          price: 475,
          cost: 80,
          stock: 80,
          minStock: 10,
          description: 'Double espresso shot with milk over ice.',
        },
        {
          sku: 'FOOD-001',
          name: 'Avocado Toast',
          categoryId: cat2Id,
          price: 950,
          cost: 250,
          stock: 25,
          minStock: 5,
          description: 'Sourdough bread topped with fresh crushed avocados, seeds, and microgreens.',
        },
        {
          sku: 'FOOD-002',
          name: 'Croissant',
          categoryId: cat2Id,
          price: 375,
          cost: 90,
          stock: 40,
          minStock: 8,
          description: 'Buttery, flaky French pastry.',
        },
        {
          sku: 'DESS-001',
          name: 'Tiramisu',
          categoryId: cat3Id,
          price: 750,
          cost: 180,
          stock: 15,
          minStock: 4,
          description: 'Classic Italian dessert with espresso-dipped ladyfingers and mascarpone.',
        },
      ]);
    }


    // Seed initial sample customers if empty
    const existingCust = await db.select().from(customers).limit(1);
    if (existingCust.length === 0) {
      await db.insert(customers).values([
        {
          name: 'Jane Cooper',
          email: 'jane.cooper@example.com',
          phone: '(555) 234-5678',
          loyaltyPoints: 420,
          totalSpentCents: 68550,
          ordersCount: 18,
          tier: 'Gold',
          notes: 'Prefers oat milk for espresso drinks. VIP customer.',
        },
        {
          name: 'Alex Smith',
          email: 'alex.smith@example.com',
          phone: '(555) 876-5432',
          loyaltyPoints: 180,
          totalSpentCents: 24000,
          ordersCount: 8,
          tier: 'Silver',
          notes: 'Regular morning coffee buyer.',
        },
        {
          name: 'Carlos Mendoza',
          email: 'carlos.m@example.com',
          phone: '(555) 345-6789',
          loyaltyPoints: 1250,
          totalSpentCents: 142000,
          ordersCount: 32,
          tier: 'Platinum',
          notes: 'Catering client & corporate account holder.',
        },
        {
          name: 'Sarah Jenkins',
          email: 'sarah.j@example.com',
          phone: '(555) 901-2345',
          loyaltyPoints: 45,
          totalSpentCents: 6500,
          ordersCount: 2,
          tier: 'Bronze',
          notes: 'New loyalty member.',
        },
        {
          name: 'Michael Brown',
          email: 'mbrown@example.com',
          phone: '(555) 432-1098',
          loyaltyPoints: 310,
          totalSpentCents: 48000,
          ordersCount: 12,
          tier: 'Silver',
          notes: 'Enjoys seasonal pastries.',
        },
      ]);
      console.log('Seeded sample customers into database');
    }

    // Seed initial staff activity logs if empty
    const existingLogs = await db.select().from(auditLogs).limit(1);
    if (existingLogs.length === 0) {
      await db.insert(auditLogs).values([
        {
          actorUid: 'Sarah Jenkins',
          actorEmail: 'sarah.cashier@pos.local',
          action: 'MANUAL_PRICE_OVERRIDE',
          details: 'Price overridden for "A5 Wagyu Steak 8oz" from $85.00 to $70.00 (Reason: VIP Manager Discount approved)',
          createdAt: new Date(Date.now() - 1000 * 60 * 25), // 25 mins ago
        },
        {
          actorUid: 'Marcus Vance',
          actorEmail: 'marcus.shift@pos.local',
          action: 'VOID_ITEM',
          details: 'Voided 2x "Espresso Martini" ($32.00 subtotal) from Cart Order (Reason: Customer changed mind before payment)',
          createdAt: new Date(Date.now() - 1000 * 60 * 85), // 1.4 hrs ago
        },
        {
          actorUid: 'Alex Rivera (Admin)',
          actorEmail: 'admin@pos.local',
          action: 'REFUND_TRANSACTION',
          details: 'Full refund of $124.50 processed for Transaction #TXN-10492 to original Card ending in 4242 (Reason: Returned damaged goods)',
          createdAt: new Date(Date.now() - 1000 * 60 * 210), // 3.5 hrs ago
        },
        {
          actorUid: 'Sarah Jenkins',
          actorEmail: 'sarah.cashier@pos.local',
          action: 'MANUAL_PRICE_OVERRIDE',
          details: 'Custom item created "Off-Menu Seafood Platter Special" with manual price set to $115.00',
          createdAt: new Date(Date.now() - 1000 * 60 * 380), // 6.3 hrs ago
        },
        {
          actorUid: 'Marcus Vance',
          actorEmail: 'marcus.shift@pos.local',
          action: 'CLOSE_SHIFT',
          details: 'Closed Shift #102. Opening Float: $100.00, Cash Sales: $340.00, Expected: $440.00, Actual: $435.00, Discrepancy: -$5.00 (Shortage noted)',
          createdAt: new Date(Date.now() - 1000 * 60 * 720), // 12 hrs ago
        },
        {
          actorUid: 'Alex Rivera (Admin)',
          actorEmail: 'admin@pos.local',
          action: 'DISCOUNT_APPLIED',
          details: '25% Managerial Bill Discount ($28.75 value) applied to Register Order #TXN-10488',
          createdAt: new Date(Date.now() - 1000 * 60 * 1440), // 1 day ago
        },
      ]);
      console.log('Seeded sample staff activity logs');
    }
  } catch (err) {
    console.warn('DB schema check warning:', err);
  }

  // Health check
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  // -----------------------------
  // AUTH & USER SYNC
  // -----------------------------
  app.get('/api/auth/me', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.user) return res.status(401).json({ error: 'Unauthenticated' });
      const user = await getOrCreateUser(req.user.uid, req.user.email || 'user@pos.local', (req.user as any).name || (req.user as any).name);
      res.json(user);
    } catch (error: any) {
      console.error('Error in GET /api/auth/me:', error);
      res.status(500).json({ error: 'Failed to fetch user profile' });
    }
  });

  app.post('/api/auth/sync', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { name, role } = req.body;
      if (!req.user) return res.status(401).json({ error: 'Unauthenticated' });
      const user = await getOrCreateUser(req.user.uid, req.user.email || 'user@pos.local', name, role);
      res.json(user);
    } catch (error: any) {
      console.error('Error in POST /api/auth/sync:', error);
      res.status(500).json({ error: 'Failed to sync user' });
    }
  });

  // -----------------------------
  // LOCAL AUTHENTICATION
  // -----------------------------
  app.post('/api/auth/local-register', async (req, res) => {
    try {
      const { name, email, password } = req.body;
      if (!name || !email || !password) {
        return res.status(400).json({ error: 'Name, email, and password are required' });
      }

      // Check if email already exists
      const existingUser = await db.select().from(users).where(eq(users.email, email.trim())).limit(1);
      if (existingUser.length > 0) {
        return res.status(400).json({ error: 'Email address already registered' });
      }

      // Hash password using built-in crypto module
      const crypto = await import('crypto');
      const passwordHash = crypto.createHash('sha256').update(password).digest('hex');

      // Generate a unique local UID
      const uid = `local-${crypto.randomUUID()}`;

      await db.insert(users).values({
        uid,
        email: email.trim(),
        name: name.trim(),
        passwordHash,
        role: 'admin', // default to admin for new register local staff
      });

      const [newUser] = await db.select().from(users).where(eq(users.uid, uid)).limit(1);

      // Log Audit
      await db.insert(auditLogs).values({
        actorUid: uid,
        actorEmail: email,
        action: 'LOCAL_SIGN_UP',
        details: `Created new local user account "${name}"`,
      });

      res.json({
        email: newUser.email,
        name: newUser.name,
        role: newUser.role,
        uid: newUser.uid,
      });
    } catch (error: any) {
      console.error('Error in POST /api/auth/local-register:', error);
      res.status(500).json({ error: 'Registration failed. Please try again.' });
    }
  });

  app.post('/api/auth/local-login', async (req, res) => {
    try {
      const { email, password } = req.body;
      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required' });
      }

      // Query user
      const userList = await db.select().from(users).where(eq(users.email, email.trim())).limit(1);
      if (userList.length === 0) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      const matchUser = userList[0];

      // Verify password hash
      const crypto = await import('crypto');
      const inputHash = crypto.createHash('sha256').update(password).digest('hex');

      if (matchUser.passwordHash !== inputHash) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      res.json({
        email: matchUser.email,
        name: matchUser.name,
        role: matchUser.role,
        uid: matchUser.uid,
        requirePasswordChange: matchUser.requirePasswordChange,
      });
    } catch (error: any) {
      console.error('Error in POST /api/auth/local-login:', error);
      res.status(500).json({ error: 'Login failed. Please try again.' });
    }
  });

  // -----------------------------
  // ADMIN USER MANAGEMENT & PASSWORDS
  // -----------------------------
  const verifyAdmin = async (req: AuthRequest, res: express.Response, next: express.NextFunction) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthenticated' });
    try {
      const userList = await db.select().from(users).where(eq(users.uid, req.user.uid)).limit(1);
      if (userList.length === 0 || !['admin', 'manager', 'supervisor'].includes(userList[0].role)) {
        return res.status(403).json({ error: 'Forbidden: Admin access required' });
      }
      next();
    } catch (err) {
      res.status(500).json({ error: 'Failed to verify admin status' });
    }
  };

  app.post('/api/admin/users', requireAuth, verifyAdmin, async (req: AuthRequest, res) => {
    try {
      const { name, email, role, password } = req.body;
      if (!name || !email || !role || !password) {
        return res.status(400).json({ error: 'Name, email, role, and initial password are required' });
      }

      const existingUser = await db.select().from(users).where(eq(users.email, email.trim())).limit(1);
      if (existingUser.length > 0) {
        return res.status(400).json({ error: 'Email address already registered' });
      }

      const crypto = await import('crypto');
      const passwordHash = crypto.createHash('sha256').update(password).digest('hex');
      const uid = `local-${crypto.randomUUID()}`;

      await db.insert(users).values({
        uid,
        email: email.trim(),
        name: name.trim(),
        role: role,
        passwordHash,
        requirePasswordChange: true,
      });

      const [created] = await db.select().from(users).where(eq(users.uid, uid)).limit(1);

      await db.insert(auditLogs).values({
        actorUid: req.user?.uid || 'system',
        actorEmail: req.user?.email || 'system@pos.local',
        action: 'ADMIN_CREATE_USER',
        details: `Admin created user account "${name}" with role "${role}"`,
      });

      res.json(created);
    } catch (error: any) {
      console.error('Error in POST /api/admin/users:', error);
      res.status(500).json({ error: 'Failed to create user' });
    }
  });

  app.put('/api/admin/users/:id', requireAuth, verifyAdmin, async (req: AuthRequest, res) => {
    try {
      const userId = parseInt(req.params.id);
      const { name, email, role, isActive } = req.body;

      const updates: any = {};
      if (name !== undefined) updates.name = name.trim();
      if (email !== undefined) updates.email = email.trim();
      if (role !== undefined) updates.role = role;
      if (isActive !== undefined) updates.isActive = Boolean(isActive);

      await db.update(users).set(updates).where(eq(users.id, userId));
      const [updated] = await db.select().from(users).where(eq(users.id, userId)).limit(1);

      await db.insert(auditLogs).values({
        actorUid: req.user?.uid || 'system',
        actorEmail: req.user?.email || 'system@pos.local',
        action: 'ADMIN_UPDATE_USER',
        details: `Admin updated user "${updated.name}" (ID: ${userId})`,
      });

      res.json(updated);
    } catch (error: any) {
      console.error('Error in PUT /api/admin/users/:id:', error);
      res.status(500).json({ error: 'Failed to update user' });
    }
  });

  app.post('/api/admin/users/:id/reset-password', requireAuth, verifyAdmin, async (req: AuthRequest, res) => {
    try {
      const userId = parseInt(req.params.id);
      const { password } = req.body;
      if (!password) {
        return res.status(400).json({ error: 'New password is required' });
      }

      const crypto = await import('crypto');
      const passwordHash = crypto.createHash('sha256').update(password).digest('hex');

      await db.update(users)
        .set({ passwordHash, requirePasswordChange: true })
        .where(eq(users.id, userId));

      const [userRec] = await db.select().from(users).where(eq(users.id, userId)).limit(1);

      await db.insert(auditLogs).values({
        actorUid: req.user?.uid || 'system',
        actorEmail: req.user?.email || 'system@pos.local',
        action: 'ADMIN_RESET_PASSWORD',
        details: `Admin reset password for user "${userRec.name}" (ID: ${userId})`,
      });

      res.json({ success: true, message: 'Password reset successfully' });
    } catch (error: any) {
      console.error('Error in POST /api/admin/users/:id/reset-password:', error);
      res.status(500).json({ error: 'Failed to reset password' });
    }
  });

  app.post('/api/auth/local-change-password', async (req, res) => {
    try {
      const { email, oldPassword, newPassword } = req.body;
      if (!email || !oldPassword || !newPassword) {
        return res.status(400).json({ error: 'Email, old password, and new password are required' });
      }

      const userList = await db.select().from(users).where(eq(users.email, email.trim())).limit(1);
      if (userList.length === 0) {
        return res.status(404).json({ error: 'User not found' });
      }

      const matchUser = userList[0];
      const crypto = await import('crypto');
      const oldHash = crypto.createHash('sha256').update(oldPassword).digest('hex');

      if (matchUser.passwordHash !== oldHash) {
        return res.status(400).json({ error: 'Invalid old password' });
      }

      const newHash = crypto.createHash('sha256').update(newPassword).digest('hex');
      await db.update(users)
        .set({ passwordHash: newHash, requirePasswordChange: false })
        .where(eq(users.id, matchUser.id));

      await db.insert(auditLogs).values({
        actorUid: matchUser.uid,
        actorEmail: matchUser.email,
        action: 'LOCAL_PASSWORD_CHANGE',
        details: `User "${matchUser.name}" successfully updated their password`,
      });

      res.json({ success: true, message: 'Password updated successfully' });
    } catch (error: any) {
      console.error('Error in POST /api/auth/local-change-password:', error);
      res.status(500).json({ error: 'Failed to change password' });
    }
  });

  app.post('/api/auth/local-reset-password', async (req, res) => {
    try {
      const { email, pin, newPassword } = req.body;
      if (!email || !pin || !newPassword) {
        return res.status(400).json({ error: 'Email, PIN, and new password are required' });
      }

      const userList = await db.select().from(users).where(eq(users.email, email.trim())).limit(1);
      if (userList.length === 0) {
        return res.status(404).json({ error: 'User not found' });
      }

      const matchUser = userList[0];
      if (matchUser.pin !== pin.trim()) {
        return res.status(400).json({ error: 'Invalid staff PIN verification' });
      }

      const crypto = await import('crypto');
      const passwordHash = crypto.createHash('sha256').update(newPassword).digest('hex');

      await db.update(users)
        .set({ passwordHash, requirePasswordChange: false })
        .where(eq(users.id, matchUser.id));

      await db.insert(auditLogs).values({
        actorUid: matchUser.uid,
        actorEmail: matchUser.email,
        action: 'LOCAL_PASSWORD_RESET',
        details: `User "${matchUser.name}" successfully reset their password via email and PIN verification`,
      });

      res.json({
        email: matchUser.email,
        name: matchUser.name,
        role: matchUser.role,
        uid: matchUser.uid,
        requirePasswordChange: false,
      });
    } catch (error: any) {
      console.error('Error in POST /api/auth/local-reset-password:', error);
      res.status(500).json({ error: 'Failed to reset password' });
    }
  });

  // -----------------------------
  // CATEGORIES & PRODUCTS
  // -----------------------------
  app.get('/api/categories', async (req, res) => {
    try {
      const catList = await db.select().from(categories);
      res.json(catList);
    } catch (error: any) {
      console.error('Error fetching categories:', error);
      res.status(500).json({ error: 'Failed to fetch categories' });
    }
  });

  app.post('/api/categories', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { name, color } = req.body;
      if (!name) return res.status(400).json({ error: 'Category name required' });
      await db.insert(categories).values({ name, color });
      const [newCat] = await db.select().from(categories).where(eq(categories.name, name)).limit(1);
      res.json(newCat);
    } catch (error: any) {
      console.error('Error creating category:', error);
      res.status(500).json({ error: 'Failed to create category' });
    }
  });

  app.delete('/api/categories/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const catId = parseInt(req.params.id);
      
      // Update any products referencing this category to null
      await db.update(products).set({ categoryId: null }).where(eq(products.categoryId, catId));
      
      // Delete the category
      await db.delete(categories).where(eq(categories.id, catId));
      
      res.json({ success: true, message: 'Category deleted successfully' });
    } catch (error: any) {
      console.error('Error deleting category:', error);
      res.status(500).json({ error: 'Failed to delete category' });
    }
  });

  app.get('/api/products', async (req, res) => {
    try {
      const allProducts = await db
        .select({
          id: products.id,
          sku: products.sku,
          barcode: products.barcode,
          name: products.name,
          categoryId: products.categoryId,
          categoryName: categories.name,
          price: products.price,
          cost: products.cost,
          stock: products.stock,
          minStock: products.minStock,
          imageUrl: products.imageUrl,
          description: products.description,
          modifiers: products.modifiers,
          isActive: products.isActive,
        })
        .from(products)
        .leftJoin(categories, eq(products.categoryId, categories.id))
        .orderBy(desc(products.id));

      const parsedProducts = allProducts.map((p) => {
        let parsedMods = [];
        if (p.modifiers) {
          try {
            parsedMods = JSON.parse(p.modifiers);
          } catch (e) {
            parsedMods = [];
          }
        }
        return {
          ...p,
          modifiers: parsedMods,
        };
      });

      res.json(parsedProducts);
    } catch (error: any) {
      console.error('Error fetching products:', error);
      res.status(500).json({ error: 'Failed to fetch products' });
    }
  });

  app.post('/api/products', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { sku, barcode, name, categoryId, price, cost, stock, minStock, imageUrl, description, modifiers } = req.body;
      if (!sku || !name || price === undefined) {
        return res.status(400).json({ error: 'SKU, Name and Price are required' });
      }

      const modsJson = modifiers ? (typeof modifiers === 'string' ? modifiers : JSON.stringify(modifiers)) : null;

      await db.insert(products).values({
        sku,
        barcode: barcode || null,
        name,
        categoryId: categoryId ? parseInt(categoryId) : null,
        price: parseInt(price),
        cost: cost ? parseInt(cost) : 0,
        stock: stock ? parseInt(stock) : 0,
        minStock: minStock ? parseInt(minStock) : 5,
        imageUrl: imageUrl || null,
        description: description || null,
        modifiers: modsJson,
      });

      const [newProd] = await db.select().from(products).where(eq(products.sku, sku)).limit(1);

      // Log Audit
      await db.insert(auditLogs).values({
        actorUid: req.user?.uid || 'system',
        actorEmail: req.user?.email || 'system@pos.local',
        action: 'CREATE_PRODUCT',
        details: `Created product "${name}" (SKU: ${sku})`,
      });

      let parsed = newProd;
      if (newProd.modifiers) {
        try {
          parsed = { ...newProd, modifiers: JSON.parse(newProd.modifiers) } as any;
        } catch (e) {}
      }

      res.json(parsed);
    } catch (error: any) {
      console.error('Error creating product:', error);
      res.status(500).json({ error: 'Failed to create product. Check SKU uniqueness.' });
    }
  });

  app.put('/api/products/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const prodId = parseInt(req.params.id);
      const { name, categoryId, price, cost, stock, minStock, barcode, imageUrl, description, isActive, modifiers } = req.body;

      const updateData: any = {};
      if (name !== undefined) updateData.name = name;
      if (categoryId !== undefined) updateData.categoryId = categoryId ? parseInt(categoryId) : null;
      if (price !== undefined) updateData.price = parseInt(price);
      if (cost !== undefined) updateData.cost = parseInt(cost);
      if (stock !== undefined) updateData.stock = parseInt(stock);
      if (minStock !== undefined) updateData.minStock = parseInt(minStock);
      if (barcode !== undefined) updateData.barcode = barcode;
      if (imageUrl !== undefined) updateData.imageUrl = imageUrl;
      if (description !== undefined) updateData.description = description;
      if (isActive !== undefined) updateData.isActive = Boolean(isActive);
      if (modifiers !== undefined) {
        updateData.modifiers = modifiers ? (typeof modifiers === 'string' ? modifiers : JSON.stringify(modifiers)) : null;
      }

      await db.update(products)
        .set(updateData)
        .where(eq(products.id, prodId));

      const [updated] = await db.select().from(products).where(eq(products.id, prodId)).limit(1);

      let parsed = updated;
      if (updated && updated.modifiers) {
        try {
          parsed = { ...updated, modifiers: JSON.parse(updated.modifiers) } as any;
        } catch (e) {}
      }

      res.json(parsed);
    } catch (error: any) {
      console.error('Error updating product:', error);
      res.status(500).json({ error: 'Failed to update product' });
    }
  });

  app.delete('/api/products/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const prodId = parseInt(req.params.id);
      
      const usedInTransactions = await db
        .select()
        .from(transactionItems)
        .where(eq(transactionItems.productId, prodId))
        .limit(1);

      if (usedInTransactions.length > 0) {
        await db
          .update(products)
          .set({ isActive: false })
          .where(eq(products.id, prodId));
        res.json({ success: true, message: 'Product is referenced in past transactions. It has been deactivated/hidden instead of deleted.' });
      } else {
        await db.delete(products).where(eq(products.id, prodId));
        res.json({ success: true, message: 'Product deleted successfully' });
      }
    } catch (error: any) {
      console.error('Error deleting product:', error);
      res.status(500).json({ error: 'Failed to delete product' });
    }
  });

  // -----------------------------
  // CUSTOMER DATABASE & LOYALTY
  // -----------------------------
  app.get('/api/customers', async (req, res) => {
    try {
      const { q } = req.query;
      let query = db.select().from(customers);

      if (q && typeof q === 'string') {
        const searchStr = `%${q.trim()}%`;
        const customerList = await db
          .select()
          .from(customers)
          .where(
            or(
              like(customers.name, searchStr),
              like(customers.email, searchStr),
              like(customers.phone, searchStr)
            )
          )
          .orderBy(desc(customers.loyaltyPoints));
        return res.json(customerList);
      }

      const allCustomers = await db.select().from(customers).orderBy(desc(customers.loyaltyPoints));
      res.json(allCustomers);
    } catch (error: any) {
      console.error('Error fetching customers:', error);
      res.status(500).json({ error: 'Failed to fetch customer database' });
    }
  });

  app.post('/api/customers', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { name, email, phone, notes, loyaltyPoints } = req.body;
      if (!name) return res.status(400).json({ error: 'Customer name is required' });

      const initialPoints = loyaltyPoints !== undefined ? parseInt(loyaltyPoints) : 50;

      const result = await db
        .insert(customers)
        .values({
          name: name.trim(),
          email: email ? email.trim() : null,
          phone: phone ? phone.trim() : null,
          loyaltyPoints: initialPoints,
          totalSpentCents: 0,
          ordersCount: 0,
          tier: 'Bronze',
          notes: notes ? notes.trim() : null,
        });

      const insertId = (result as any)[0].insertId;
      const [newCustomer] = await db.select().from(customers).where(eq(customers.id, insertId));

      // Log Audit
      await db.insert(auditLogs).values({
        actorUid: req.user?.uid || 'system',
        actorEmail: req.user?.email || 'system@pos.local',
        action: 'CREATE_CUSTOMER_PROFILE',
        details: `Created customer profile for ${newCustomer.name} (ID: ${newCustomer.id})`,
      });

      res.json(newCustomer);
    } catch (error: any) {
      console.error('Error creating customer:', error);
      res.status(500).json({ error: 'Failed to create customer profile' });
    }
  });

  app.get('/api/customers/:id', async (req, res) => {
    try {
      const custId = parseInt(req.params.id);
      const [customer] = await db.select().from(customers).where(eq(customers.id, custId));
      if (!customer) return res.status(404).json({ error: 'Customer not found' });
      res.json(customer);
    } catch (error: any) {
      console.error('Error fetching customer profile:', error);
      res.status(500).json({ error: 'Failed to fetch customer' });
    }
  });

  app.put('/api/customers/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const custId = parseInt(req.params.id);
      const { name, email, phone, loyaltyPoints, notes } = req.body;

      const updates: any = { updatedAt: new Date() };
      if (name !== undefined) updates.name = name;
      if (email !== undefined) updates.email = email;
      if (phone !== undefined) updates.phone = phone;
      if (notes !== undefined) updates.notes = notes;
      if (loyaltyPoints !== undefined) updates.loyaltyPoints = parseInt(loyaltyPoints);

      await db
        .update(customers)
        .set(updates)
        .where(eq(customers.id, custId));

      const [updated] = await db.select().from(customers).where(eq(customers.id, custId));

      res.json(updated);
    } catch (error: any) {
      console.error('Error updating customer:', error);
      res.status(500).json({ error: 'Failed to update customer' });
    }
  });

  app.get('/api/customers/:id/transactions', async (req, res) => {
    try {
      const custId = parseInt(req.params.id);
      const [cust] = await db.select().from(customers).where(eq(customers.id, custId));
      if (!cust) return res.status(404).json({ error: 'Customer not found' });

      // Fetch transactions matching customerId OR customerEmail/Name
      let userTxns = await db
        .select()
        .from(transactions)
        .where(eq(transactions.customerId, custId))
        .orderBy(desc(transactions.id));

      if (userTxns.length === 0 && cust.email) {
        userTxns = await db
          .select()
          .from(transactions)
          .where(eq(transactions.customerEmail, cust.email))
          .orderBy(desc(transactions.id));
      }

      const txnsWithItems = await Promise.all(
        userTxns.map(async (txn) => {
          const items = await db
            .select()
            .from(transactionItems)
            .where(eq(transactionItems.transactionId, txn.id));

          return {
            ...txn,
            items,
          };
        })
      );

      res.json(txnsWithItems);
    } catch (error: any) {
      console.error('Error fetching customer transactions:', error);
      res.status(500).json({ error: 'Failed to fetch customer purchase history' });
    }
  });

  // -----------------------------
  // TRANSACTIONS & OFFLINE SYNC
  // -----------------------------
  app.post('/api/transactions', requireAuth, async (req: AuthRequest, res) => {
    try {
      const {
        transactionCode,
        cashierName,
        customerId,
        customerName,
        customerEmail,
        loyaltyPointsRedeemed,
        subtotal,
        taxAmount,
        discountAmount,
        totalAmount,
        paymentMethod,
        paymentDetails,
        items,
      } = req.body;

      if (!items || !items.length) {
        return res.status(400).json({ error: 'Transaction must contain items' });
      }

      const txnCode = transactionCode || `TXN-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

      // Calculate earned points: 1 point for every $1 spent
      const totalCents = parseInt(totalAmount);
      const pointsEarned = Math.floor(totalCents / 100);
      const pointsRedeemed = loyaltyPointsRedeemed ? parseInt(loyaltyPointsRedeemed) : 0;

      let targetCustomerId: number | null = customerId ? parseInt(customerId) : null;

      // If no customerId but email is provided, try to find existing customer
      if (!targetCustomerId && customerEmail) {
        const [existing] = await db
          .select()
          .from(customers)
          .where(eq(customers.email, customerEmail.trim()));
        if (existing) {
          targetCustomerId = existing.id;
        }
      }

      // 1. Insert Transaction
      await db.insert(transactions).values({
        transactionCode: txnCode,
        cashierUid: req.user?.uid || 'cashier-anon',
        cashierName: cashierName || 'Cashier',
        customerId: targetCustomerId,
        customerName: customerName || 'Walk-in Customer',
        customerEmail: customerEmail || null,
        loyaltyPointsEarned: pointsEarned,
        loyaltyPointsRedeemed: pointsRedeemed,
        subtotal: parseInt(subtotal),
        taxAmount: parseInt(taxAmount),
        discountAmount: discountAmount ? parseInt(discountAmount) : 0,
        totalAmount: totalCents,
        paymentMethod,
        paymentDetails: typeof paymentDetails === 'object' ? JSON.stringify(paymentDetails) : paymentDetails,
        isOfflineSynced: false,
      });

      const [newTxn] = await db.select().from(transactions).where(eq(transactions.transactionCode, txnCode)).limit(1);

      // 2. Update Customer Loyalty Points & History Stats
      if (targetCustomerId) {
        const [targetCust] = await db.select().from(customers).where(eq(customers.id, targetCustomerId));
        if (targetCust) {
          const newPoints = Math.max(0, targetCust.loyaltyPoints - pointsRedeemed + pointsEarned);
          const newTotalSpent = targetCust.totalSpentCents + totalCents;
          const newOrdersCount = targetCust.ordersCount + 1;

          let newTier = 'Bronze';
          if (newTotalSpent >= 100000) newTier = 'Platinum';
          else if (newTotalSpent >= 50000) newTier = 'Gold';
          else if (newTotalSpent >= 20000) newTier = 'Silver';

          await db
            .update(customers)
            .set({
              loyaltyPoints: newPoints,
              totalSpentCents: newTotalSpent,
              ordersCount: newOrdersCount,
              tier: newTier,
              updatedAt: new Date(),
            })
            .where(eq(customers.id, targetCustomerId));
        }
      }

      // 2. Insert Transaction Items & Deduct Stock
      for (const item of items) {
        await db.insert(transactionItems).values({
          transactionId: newTxn.id,
          productId: item.productId,
          productName: item.productName,
          quantity: parseInt(item.quantity),
          unitPrice: parseInt(item.unitPrice),
          totalPrice: parseInt(item.totalPrice),
          selectedModifiers: item.selectedModifiers ? JSON.stringify(item.selectedModifiers) : null,
          notes: item.notes || null,
        });

        // Deduct inventory
        await db.execute(
          sql`UPDATE products SET stock = GREATEST(0, stock - ${parseInt(item.quantity)}) WHERE id = ${item.productId}`
        );
      }

      // Log Consent if email provided
      if (customerEmail) {
        await db.insert(gdprConsents).values({
          customerEmail,
          marketingConsent: false,
          dataRetentionConsent: true,
        });
      }

      res.json({ success: true, transaction: newTxn });
    } catch (error: any) {
      console.error('Error creating transaction:', error);
      res.status(500).json({ error: 'Failed to complete transaction' });
    }
  });

  // Batch Sync for Offline Queue
  app.post('/api/transactions/batch-sync', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { queue } = req.body;
      if (!Array.isArray(queue) || !queue.length) {
        return res.json({ syncedCount: 0, message: 'Queue empty' });
      }

      let syncedCount = 0;
      for (const offlineItem of queue) {
        try {
          const existingTxn = await db.select().from(transactions).where(eq(transactions.transactionCode, offlineItem.transactionCode)).limit(1);
          let newTxn;
          if (existingTxn.length === 0) {
            await db.insert(transactions).values({
              transactionCode: offlineItem.transactionCode,
              cashierUid: offlineItem.cashierUid || req.user?.uid || 'offline-cashier',
              cashierName: offlineItem.cashierName || 'Offline Cashier',
              customerName: offlineItem.customerName || 'Walk-in Customer',
              customerEmail: offlineItem.customerEmail || null,
              subtotal: parseInt(offlineItem.subtotal),
              taxAmount: parseInt(offlineItem.taxAmount),
              discountAmount: parseInt(offlineItem.discountAmount || 0),
              totalAmount: parseInt(offlineItem.totalAmount),
              paymentMethod: offlineItem.paymentMethod,
              paymentDetails: typeof offlineItem.paymentDetails === 'object' ? JSON.stringify(offlineItem.paymentDetails) : offlineItem.paymentDetails,
              isOfflineSynced: true,
            });
            const [createdTxn] = await db.select().from(transactions).where(eq(transactions.transactionCode, offlineItem.transactionCode)).limit(1);
            newTxn = createdTxn;
          }

          if (newTxn) {
            for (const item of offlineItem.items) {
              await db.insert(transactionItems).values({
                transactionId: newTxn.id,
                productId: item.productId,
                productName: item.productName,
                quantity: parseInt(item.quantity),
                unitPrice: parseInt(item.unitPrice),
                totalPrice: parseInt(item.totalPrice),
                selectedModifiers: item.selectedModifiers ? JSON.stringify(item.selectedModifiers) : null,
                notes: item.notes || null,
              });

              await db.execute(
                sql`UPDATE products SET stock = GREATEST(0, stock - ${parseInt(item.quantity)}) WHERE id = ${item.productId}`
              );
            }
            syncedCount++;
          }
        } catch (itemErr) {
          console.error('Error syncing individual offline transaction:', itemErr);
        }
      }

      await db.insert(auditLogs).values({
        actorUid: req.user?.uid || 'system',
        actorEmail: req.user?.email || 'system@pos.local',
        action: 'OFFLINE_BATCH_SYNC',
        details: `Synced ${syncedCount} offline transactions successfully`,
      });

      res.json({ success: true, syncedCount });
    } catch (error: any) {
      console.error('Error in batch sync:', error);
      res.status(500).json({ error: 'Failed to batch sync offline items' });
    }
  });

  app.get('/api/transactions', async (req, res) => {
    try {
      const limitVal = req.query.limit ? parseInt(req.query.limit as string) : 250;
      const recentTxns = await db
        .select()
        .from(transactions)
        .orderBy(desc(transactions.id))
        .limit(limitVal);

      // Attach items
      const txnsWithItems = await Promise.all(
        recentTxns.map(async (txn) => {
          const items = await db
            .select()
            .from(transactionItems)
            .where(eq(transactionItems.transactionId, txn.id));

          const itemsWithParsedModifiers = items.map((i) => {
            let selectedMods = [];
            if (i.selectedModifiers) {
              try {
                selectedMods = JSON.parse(i.selectedModifiers);
              } catch (e) {
                selectedMods = [];
              }
            }
            return {
              ...i,
              selectedModifiers: selectedMods,
            };
          });

          return { ...txn, items: itemsWithParsedModifiers };
        })
      );

      res.json(txnsWithItems);
    } catch (error: any) {
      console.error('Error fetching transactions:', error);
      res.status(500).json({ error: 'Failed to fetch transactions' });
    }
  });

  // -----------------------------
  // ANALYTICS & INSIGHTS
  // -----------------------------
  app.get('/api/analytics', async (req, res) => {
    try {
      const allTxns = await db.select().from(transactions).where(eq(transactions.status, 'completed'));

      let totalRevenueCents = 0;
      let totalTransactions = allTxns.length;
      let totalUnitsSold = 0;

      const categoryMap: Record<string, { totalCents: number; itemCount: number }> = {};
      const paymentMap: Record<string, { totalCents: number; count: number }> = {};
      const productMap: Record<string, { productId: number; productName: string; quantitySold: number; totalCents: number }> = {};
      const hourlyMap: Record<string, { totalCents: number; count: number }> = {};

      // Initialize 30-day map with clean YYYY-MM-DD keys
      const dailyMap: Record<string, { date: string; revenueCents: number; transactionsCount: number }> = {};
      const now = new Date();
      for (let i = 29; i >= 0; i--) {
        const d = new Date(now);
        d.setDate(d.getDate() - i);
        const dateStr = d.toISOString().slice(0, 10);
        dailyMap[dateStr] = { date: dateStr, revenueCents: 0, transactionsCount: 0 };
      }

      allTxns.forEach((t) => {
        totalRevenueCents += t.totalAmount;

        // Payment breakdown
        const method = t.paymentMethod || 'cash';
        if (!paymentMap[method]) paymentMap[method] = { totalCents: 0, count: 0 };
        paymentMap[method].totalCents += t.totalAmount;
        paymentMap[method].count += 1;

        // Hourly
        const date = t.createdAt ? new Date(t.createdAt) : new Date();
        const hourLabel = `${date.getHours().toString().padStart(2, '0')}:00`;
        if (!hourlyMap[hourLabel]) hourlyMap[hourLabel] = { totalCents: 0, count: 0 };
        hourlyMap[hourLabel].totalCents += t.totalAmount;
        hourlyMap[hourLabel].count += 1;

        // Daily (30 days)
        const dateStr = t.createdAt ? new Date(t.createdAt).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
        if (dailyMap[dateStr]) {
          dailyMap[dateStr].revenueCents += t.totalAmount;
          dailyMap[dateStr].transactionsCount += 1;
        }
      });

      // Fetch items for product & category breakdowns
      const allItems = await db
        .select({
          productId: transactionItems.productId,
          productName: transactionItems.productName,
          quantity: transactionItems.quantity,
          totalPrice: transactionItems.totalPrice,
          categoryName: categories.name,
        })
        .from(transactionItems)
        .leftJoin(products, eq(transactionItems.productId, products.id))
        .leftJoin(categories, eq(products.categoryId, categories.id));

      allItems.forEach((i) => {
        totalUnitsSold += i.quantity;

        // Category breakdown
        const cat = i.categoryName || 'General';
        if (!categoryMap[cat]) categoryMap[cat] = { totalCents: 0, itemCount: 0 };
        categoryMap[cat].totalCents += i.totalPrice;
        categoryMap[cat].itemCount += i.quantity;

        // Product breakdown
        const key = `${i.productId}-${i.productName}`;
        if (!productMap[key]) {
          productMap[key] = {
            productId: i.productId || 0,
            productName: i.productName,
            quantitySold: 0,
            totalCents: 0,
          };
        }
        productMap[key].quantitySold += i.quantity;
        productMap[key].totalCents += i.totalPrice;
      });

      const topProducts = Object.values(productMap)
        .sort((a, b) => b.quantitySold - a.quantitySold)
        .slice(0, 5);

      const categoryBreakdown = Object.entries(categoryMap).map(([categoryName, val]) => ({
        categoryName,
        totalCents: val.totalCents,
        itemCount: val.itemCount,
      }));

      const paymentMethodBreakdown = Object.entries(paymentMap).map(([method, val]) => ({
        method,
        totalCents: val.totalCents,
        count: val.count,
      }));

      const hourlyTraffic = Object.entries(hourlyMap)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([hour, val]) => ({
          hour,
          totalCents: val.totalCents,
          count: val.count,
        }));

      const dailyRevenue = Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date));

      res.json({
        totalRevenueCents,
        totalTransactions,
        totalUnitsSold,
        averageOrderValueCents: totalTransactions > 0 ? Math.round(totalRevenueCents / totalTransactions) : 0,
        categoryBreakdown,
        paymentMethodBreakdown,
        topSellingProducts: topProducts,
        hourlyTraffic,
        dailyRevenue,
      });
    } catch (error: any) {
      console.error('Error fetching analytics:', error);
      res.status(500).json({ error: 'Failed to fetch analytics' });
    }
  });

  // -----------------------------
  // STAFF MANAGEMENT & SHIFTS
  // -----------------------------
  app.get('/api/staff', async (req, res) => {
    try {
      const staffList = await db.select().from(users).orderBy(users.id);
      res.json(staffList);
    } catch (error: any) {
      console.error('Error fetching staff:', error);
      res.status(500).json({ error: 'Failed to fetch staff members' });
    }
  });

  app.post('/api/staff', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { email, name, role, pin } = req.body;
      if (!email || !name) return res.status(400).json({ error: 'Email and Name are required' });

      // Check if user exists
      const existing = await db.select().from(users).where(eq(users.email, email));
      if (existing.length > 0) {
        await db
          .update(users)
          .set({ name, role: role || 'cashier', pin: pin || '1234' })
          .where(eq(users.email, email));

        const [updated] = await db.select().from(users).where(eq(users.email, email)).limit(1);

        await db.insert(auditLogs).values({
          actorUid: req.user?.uid || 'system',
          actorEmail: req.user?.email || 'system@pos.local',
          action: 'UPDATE_STAFF_ROLE',
          details: `Updated staff ${name} (${email}) to role ${role}`,
        });

        return res.json(updated);
      }

      const tempUid = `staff-${Date.now()}`;
      await db.insert(users).values({
        uid: tempUid,
        email,
        name,
        role: role || 'cashier',
        pin: pin || '1234',
      });

      const [newStaff] = await db.select().from(users).where(eq(users.uid, tempUid)).limit(1);

      await db.insert(auditLogs).values({
        actorUid: req.user?.uid || 'system',
        actorEmail: req.user?.email || 'system@pos.local',
        action: 'ADD_STAFF',
        details: `Added new staff member ${name} (${email}) as ${role}`,
      });

      res.json(newStaff);
    } catch (error: any) {
      console.error('Error creating staff:', error);
      res.status(500).json({ error: 'Failed to manage staff' });
    }
  });

  // Helper to calculate sales and drawer variance for a shift
  async function calculateShiftSummary(shiftId: number) {
    const [shift] = await db.select().from(shifts).where(eq(shifts.id, shiftId));
    if (!shift) return null;

    const openedAtDate = shift.openedAt ? new Date(shift.openedAt) : new Date(0);
    const closedAtDate = shift.closedAt ? new Date(shift.closedAt) : new Date();

    const shiftTxns = await db
      .select()
      .from(transactions)
      .where(
        and(
          gte(transactions.createdAt, openedAtDate),
          lte(transactions.createdAt, closedAtDate)
        )
      );

    let cashSalesCents = 0;
    let cardSalesCents = 0;
    let qrSalesCents = 0;
    let otherSalesCents = 0;
    let grossSalesCents = 0;
    let taxCollectedCents = 0;
    let discountsCents = 0;

    for (const txn of shiftTxns) {
      if (txn.status === 'refunded' || txn.status === 'void') continue;

      grossSalesCents += txn.totalAmount;
      taxCollectedCents += txn.taxAmount;
      discountsCents += txn.discountAmount || 0;

      const method = (txn.paymentMethod || 'cash').toLowerCase();
      if (method === 'cash') {
        cashSalesCents += txn.totalAmount;
      } else if (method === 'card' || method === 'stripe') {
        cardSalesCents += txn.totalAmount;
      } else if (method === 'qr_code') {
        qrSalesCents += txn.totalAmount;
      } else {
        otherSalesCents += txn.totalAmount;
      }
    }

    const openingFloatCents = shift.startAmount || 0;
    const expectedCashCents = openingFloatCents + cashSalesCents;
    const actualCashCents = shift.endAmount !== null && shift.endAmount !== undefined ? shift.endAmount : 0;
    const cashVarianceCents = actualCashCents - expectedCashCents;

    return {
      shift,
      openingFloatCents,
      cashSalesCents,
      cardSalesCents,
      qrSalesCents,
      otherSalesCents,
      grossSalesCents,
      transactionsCount: shiftTxns.length,
      taxCollectedCents,
      discountsCents,
      expectedCashCents,
      actualCashCents,
      cashVarianceCents,
    };
  }

  app.get('/api/shifts/active', requireAuth, async (req: AuthRequest, res) => {
    try {
      const cashierUid = req.user?.uid || 'cashier-anon';
      const activeShifts = await db
        .select()
        .from(shifts)
        .where(and(eq(shifts.cashierUid, cashierUid), eq(shifts.status, 'open')))
        .orderBy(desc(shifts.id))
        .limit(1);

      res.json(activeShifts[0] || null);
    } catch (error: any) {
      console.error('Error fetching active shift:', error);
      res.status(500).json({ error: 'Failed to fetch active shift' });
    }
  });

  app.get('/api/shifts/history', requireAuth, async (req: AuthRequest, res) => {
    try {
      const shiftList = await db
        .select()
        .from(shifts)
        .orderBy(desc(shifts.id))
        .limit(20);

      res.json(shiftList);
    } catch (error: any) {
      console.error('Error fetching shift history:', error);
      res.status(500).json({ error: 'Failed to fetch shift history' });
    }
  });

  app.get('/api/shifts/:id/summary', requireAuth, async (req: AuthRequest, res) => {
    try {
      const shiftId = parseInt(req.params.id);
      if (isNaN(shiftId)) return res.status(400).json({ error: 'Invalid Shift ID' });

      const summary = await calculateShiftSummary(shiftId);
      if (!summary) return res.status(404).json({ error: 'Shift not found' });

      res.json(summary);
    } catch (error: any) {
      console.error('Error calculating shift summary:', error);
      res.status(500).json({ error: 'Failed to calculate shift summary' });
    }
  });

  app.post('/api/shifts/open', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { startAmount, cashierName } = req.body;
      const cashierUid = req.user?.uid || 'cashier-anon';

      const insertRes = await db.insert(shifts).values({
        cashierUid,
        cashierName: cashierName || 'Cashier',
        startAmount: parseInt(startAmount || 0),
        status: 'open',
      });

      const insertId = (insertRes as any)[0].insertId;
      const [newShift] = await db.select().from(shifts).where(eq(shifts.id, insertId));

      res.json(newShift);
    } catch (error: any) {
      console.error('Error opening shift:', error);
      res.status(500).json({ error: 'Failed to open register shift' });
    }
  });

  app.post('/api/shifts/close', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { shiftId, endAmount, notes } = req.body;
      if (!shiftId) return res.status(400).json({ error: 'Shift ID required' });

      const parsedShiftId = parseInt(shiftId);
      const endCents = parseInt(endAmount || 0);

      // First calculate expected cash in drawer based on opening float + cash sales
      const [existingShift] = await db.select().from(shifts).where(eq(shifts.id, parsedShiftId));
      if (!existingShift) return res.status(404).json({ error: 'Shift not found' });

      const openedAtDate = existingShift.openedAt ? new Date(existingShift.openedAt) : new Date(0);
      const closedAtDate = new Date();

      // Query cash transactions completed during shift
      const shiftTxns = await db
        .select()
        .from(transactions)
        .where(
          and(
            gte(transactions.createdAt, openedAtDate),
            lte(transactions.createdAt, closedAtDate)
          )
        );

      let cashSalesCents = 0;
      for (const txn of shiftTxns) {
        if (txn.status === 'refunded' || txn.status === 'void') continue;
        const method = (txn.paymentMethod || 'cash').toLowerCase();
        if (method === 'cash') {
          cashSalesCents += txn.totalAmount;
        }
      }

      const expectedCents = (existingShift.startAmount || 0) + cashSalesCents;

      await db
        .update(shifts)
        .set({
          endAmount: endCents,
          expectedAmount: expectedCents,
          status: 'closed',
          closedAt: closedAtDate,
          notes: notes || null,
        })
        .where(eq(shifts.id, parsedShiftId));

      const [closed] = await db.select().from(shifts).where(eq(shifts.id, parsedShiftId));

      // Return full summary alongside closed shift
      const summary = await calculateShiftSummary(parsedShiftId);

      // Log in audit trail
      await db.insert(auditLogs).values({
        actorUid: req.user?.uid || 'cashier-anon',
        actorEmail: req.user?.email || 'cashier@pos.local',
        action: 'CLOSE_SHIFT',
        details: `Closed Shift #${parsedShiftId}. Float: $${((existingShift.startAmount || 0)/100).toFixed(2)}, Cash Sales: $${(cashSalesCents/100).toFixed(2)}, Expected: $${(expectedCents/100).toFixed(2)}, Actual: $${(endCents/100).toFixed(2)}, Discrepancy: $${((endCents - expectedCents)/100).toFixed(2)}`,
      });

      res.json({ closed, summary });
    } catch (error: any) {
      console.error('Error closing shift:', error);
      res.status(500).json({ error: 'Failed to close register shift' });
    }
  });

  // -----------------------------
  // GDPR COMPLIANCE & PRIVACY
  // -----------------------------
  app.post('/api/gdpr/export', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { email } = req.body;
      if (!email) return res.status(400).json({ error: 'Customer email required for DSAR export' });

      const customerTxns = await db.select().from(transactions).where(eq(transactions.customerEmail, email));
      const consents = await db.select().from(gdprConsents).where(eq(gdprConsents.customerEmail, email));

      await db.insert(auditLogs).values({
        actorUid: req.user?.uid || 'system',
        actorEmail: req.user?.email || 'system@pos.local',
        action: 'GDPR_DATA_EXPORT',
        details: `Exported personal purchase & consent records for ${email}`,
      });

      res.json({
        dataSubjectEmail: email,
        exportTimestamp: new Date().toISOString(),
        transactions: customerTxns,
        consents,
      });
    } catch (error: any) {
      console.error('Error in GDPR export:', error);
      res.status(500).json({ error: 'Failed to export GDPR data subject record' });
    }
  });

  app.post('/api/gdpr/anonymize', requireAuth, async (req: AuthRequest, res) => {
    try {
      const { email } = req.body;
      if (!email) return res.status(400).json({ error: 'Customer email required for erasure request' });

      // Anonymize in transactions
      await db
        .update(transactions)
        .set({
          customerName: 'Anonymized Data Subject',
          customerEmail: 'anonymized@gdpr-erased.local',
        })
        .where(eq(transactions.customerEmail, email));

      // Remove from consent log
      await db.delete(gdprConsents).where(eq(gdprConsents.customerEmail, email));

      await db.insert(auditLogs).values({
        actorUid: req.user?.uid || 'system',
        actorEmail: req.user?.email || 'system@pos.local',
        action: 'GDPR_RIGHT_TO_BE_FORGOTTEN',
        details: `Anonymized customer records and revoked consents for ${email}`,
      });

      res.json({ success: true, message: `Successfully anonymized records for ${email}` });
    } catch (error: any) {
      console.error('Error in GDPR anonymization:', error);
      res.status(500).json({ error: 'Failed to process erasure request' });
    }
  });

  app.get('/api/gdpr/audit-logs', requireAuth, async (req, res) => {
    try {
      const logs = await db.select().from(auditLogs).orderBy(desc(auditLogs.id)).limit(100);
      res.json(logs);
    } catch (error: any) {
      console.error('Error fetching audit logs:', error);
      res.status(500).json({ error: 'Failed to fetch security audit trail' });
    }
  });

  // -----------------------------
  // STAFF HIGH-VALUE ACTIVITY LOGS
  // -----------------------------
  app.get('/api/staff/activity-logs', async (req, res) => {
    try {
      const logs = await db.select().from(auditLogs).orderBy(desc(auditLogs.id)).limit(200);

      const formatted = logs.map(log => {
        let category: 'VOID' | 'PRICE_OVERRIDE' | 'REFUND' | 'DISCOUNT' | 'SHIFT' | 'SECURITY' | 'GENERAL' = 'GENERAL';
        let isHighValue = false;
        const act = (log.action || '').toUpperCase();

        if (act.includes('VOID') || act.includes('CLEAR')) {
          category = 'VOID';
          isHighValue = true;
        } else if (act.includes('OVERRIDE') || act.includes('CUSTOM_ITEM') || act.includes('PRICE')) {
          category = 'PRICE_OVERRIDE';
          isHighValue = true;
        } else if (act.includes('REFUND') || act.includes('RETURN')) {
          category = 'REFUND';
          isHighValue = true;
        } else if (act.includes('DISCOUNT')) {
          category = 'DISCOUNT';
          isHighValue = true;
        } else if (act.includes('SHIFT') || act.includes('DRAWER')) {
          category = 'SHIFT';
          if (log.details && (log.details.includes('Discrepancy') || log.details.includes('Shortage') || log.details.includes('Overage')) && !log.details.includes('$0.00')) {
            isHighValue = true;
          }
        } else if (act.includes('STAFF') || act.includes('ROLE') || act.includes('GDPR')) {
          category = 'SECURITY';
          isHighValue = true;
        }

        return {
          id: log.id,
          actorUid: log.actorUid,
          actorEmail: log.actorEmail,
          action: log.action,
          category,
          isHighValue,
          details: log.details,
          createdAt: log.createdAt,
        };
      });

      res.json(formatted);
    } catch (error: any) {
      console.error('Error fetching activity logs:', error);
      res.status(500).json({ error: 'Failed to fetch staff activity logs' });
    }
  });

  app.post('/api/staff/activity-logs', async (req, res) => {
    try {
      const { actorName, actorEmail, action, details } = req.body;
      if (!action || !details) {
        return res.status(400).json({ error: 'Action and details are required' });
      }

      const insertRes = await db.insert(auditLogs).values({
        actorUid: actorName || 'cashier-anon',
        actorEmail: actorEmail || 'cashier@pos.local',
        action,
        details,
      });

      const insertId = (insertRes as any)[0].insertId;
      const [newLog] = await db.select().from(auditLogs).where(eq(auditLogs.id, insertId));

      res.json(newLog);
    } catch (error: any) {
      console.error('Error recording staff activity log:', error);
      res.status(500).json({ error: 'Failed to record activity log' });
    }
  });

  // -----------------------------
  // RECEIPT SETTINGS
  // -----------------------------
  const DEFAULT_RECEIPT_SETTINGS = {
    storeName: "Chanelo's Place",
    headerSubtitle: "Fine Dining & Lounge",
    addressLine: "100 Fine Dining Boulevard, Suite 400",
    phone: "(555) 019-2831",
    email: "contact@chanelosplace.com",
    vatNumber: "VAT Reg #: CP-992014-GDPR",
    headerCustomText: "Welcome to Chanelo's Place! Premium Culinary & Beverage Service.",
    footerCustomText: "Thank you for dining with us! We appreciate your business.",
    returnPolicy: "Returns & exchanges accepted within 14 days with original receipt. No refunds on perishable food items.",
    footerSocial: "Follow us @chanelosplace | www.chanelosplace.com",
    showTaxNumber: true,
    showReturnPolicy: true,
  };

  app.get('/api/settings/receipt', async (req, res) => {
    try {
      const result = await db.execute(sql`SELECT value FROM store_settings WHERE \`key\` = 'receipt_settings'`) as any;
      const rows = Array.isArray(result) ? result : (result.rows || []);
      if (rows.length > 0 && rows[0].value) {
        const parsed = JSON.parse(rows[0].value as string);
        return res.json({ ...DEFAULT_RECEIPT_SETTINGS, ...parsed });
      }
      res.json(DEFAULT_RECEIPT_SETTINGS);
    } catch (error: any) {
      console.error('Error fetching receipt settings:', error);
      res.json(DEFAULT_RECEIPT_SETTINGS);
    }
  });

  app.put('/api/settings/receipt', async (req, res) => {
    try {
      const settings = req.body;
      const jsonVal = JSON.stringify(settings);
      await db.execute(sql`
        INSERT INTO store_settings (\`key\`, \`value\`, updated_at)
        VALUES ('receipt_settings', ${jsonVal}, NOW())
        ON DUPLICATE KEY UPDATE
        \`value\` = VALUES(\`value\`), updated_at = NOW();
      `);
      res.json({ success: true, settings });
    } catch (error: any) {
      console.error('Error updating receipt settings:', error);
      res.status(500).json({ error: 'Failed to save receipt settings' });
    }
  });

  // -----------------------------
  // VITE & STATIC SERVING
  // -----------------------------
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`POS Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
