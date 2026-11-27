import dns from 'node:dns';
import mongoose from 'mongoose';

export const connectDatabase = async () => {
  const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/erp_portal';
  try {
    try {
      await mongoose.connect(uri);
    } catch (error) {
      // Some networks/routers refuse the SRV lookups Node makes for mongodb+srv:// URIs
      // (querySrv ECONNREFUSED). Retry once using public DNS resolvers.
      if (!/querySrv|ECONNREFUSED|ENOTFOUND/.test(error.message) || !uri.startsWith('mongodb+srv://')) throw error;
      console.warn('[Database] SRV lookup failed with system DNS, retrying with public DNS (8.8.8.8, 1.1.1.1)');
      dns.setServers(['8.8.8.8', '1.1.1.1']);
      await mongoose.connect(uri);
    }
    console.log(`[Database] MongoDB Connected: ${mongoose.connection.host}`);
  } catch (error) {
    console.error(`[Database Error] ${error.message}`);
    process.exit(1);
  }
};
