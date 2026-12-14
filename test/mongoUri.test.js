const test = require('node:test');
const assert = require('node:assert/strict');
const { sanitizeMongoUri } = require('../utils/mongoUri');

test('sanitizeMongoUri percent-encodes unescaped @ and reserved chars in password without double-encoding', () => {
  assert.equal(
    sanitizeMongoUri('mongodb+srv://pain:og@pain@cluster0.673l5cj.mongodb.net/'),
    'mongodb+srv://pain:og%40pain@cluster0.673l5cj.mongodb.net/'
  );

  assert.equal(
    sanitizeMongoUri('mongodb+srv://pain:og%40pain@cluster0.673l5cj.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0'),
    'mongodb+srv://pain:og%40pain@cluster0.673l5cj.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0'
  );

  assert.equal(
    sanitizeMongoUri('mongodb://user:p@ss:w/ord@host1:27017,host2:27017/?ssl=true'),
    'mongodb://user:p%40ss%3Aw%2Ford@host1:27017,host2:27017/?ssl=true'
  );

  assert.equal(
    sanitizeMongoUri('MONGO_URI=mongodb://gagndeep0101_db_user:gagan_user@ac-pkdkyqy-shard-00-00.v2ovyxx.mongodb.net:27017/?ssl=true'),
    'mongodb://gagndeep0101_db_user:gagan_user@ac-pkdkyqy-shard-00-00.v2ovyxx.mongodb.net:27017/?ssl=true'
  );
});
