const app = require('./app');
const seed = require('./seed');
const churches = require('./churches');
const first = seed();
if (first.admin) console.log('First administrator:', first.admin);
if (first.appKey) console.log('App key (shown once, put it in the mobile app):', first.appKey);
churches.startScheduler();
const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Omega Prayer backend listening on :${port}`));
