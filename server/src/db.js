const { PrismaClient } = require('@prisma/client');
// хэш пароля покупателя не попадает ни в один ответ: читать его — только явно (omit: { passwordHash: false })
module.exports = new PrismaClient({ omit: { customer: { passwordHash: true } } });
