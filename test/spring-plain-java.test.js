const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const spring = require('../electron/spring');

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plainjava-'));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  write('pom.xml', '<project><groupId>x</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging><modules><module>tool</module><module>lib</module><module>api</module></modules></project>');
  write('tool/pom.xml', '<project><artifactId>tool</artifactId><version>1</version></project>');
  write('tool/src/main/java/com/x/Importer.java', 'package com.x;\npublic class Importer {\n  public static void main(String[] args) { }\n}\n');
  write('tool/src/main/java/com/x/cli/Export.java', 'package com.x.cli;\npublic final class Export { public static void main(final String... args) {} }\n');
  write('tool/src/test/java/com/x/TestMain.java', 'package com.x; public class TestMain { public static void main(String[] a) {} }');
  write('lib/pom.xml', '<project><artifactId>lib</artifactId><version>1</version></project>');
  write('lib/src/main/java/com/x/Util.java', 'package com.x; public class Util { static int main(int x) { return x; } }');
  write('api/pom.xml', '<project><artifactId>api</artifactId><version>1</version><build><plugins><plugin><groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>');
  write('api/src/main/java/com/x/ApiApplication.java', 'package com.x;\n@SpringBootApplication\npublic class ApiApplication { public static void main(String[] a) { SpringApplication.run(ApiApplication.class, a); } }');
  return dir;
}

test('a module that is not Spring Boot but has a main is a plain Java application, with every main it has', async () => {
  const dir = project();
  const { apps } = await spring.projects(dir);
  const plain = apps.filter((a) => a.kind === 'java');
  assert.deepEqual(plain.map((a) => a.name), ['tool'], 'the library has no main; the Boot one is Spring Boot');
  assert.deepEqual(plain[0].mainClasses, ['com.x.Importer', 'com.x.cli.Export'], 'tests are not looked at');
  assert.ok(apps.some((a) => a.name === 'api' && a.kind !== 'java'));
});

test('a plain Java application runs as IntelliJ runs one: compiled, then java with its classpath, the class it was given', async () => {
  const dir = project();
  const app = (await spring.projects(dir)).apps.find((a) => a.kind === 'java');
  const planned = spring.plan(app, { mode: 'run', profiles: 'dev', port: 9000, mainClass: 'com.x.cli.Export', args: '--all' });
  const java = planned.steps[planned.steps.length - 1];
  assert.equal(java.cmd, 'java');
  assert.deepEqual(java.args.slice(-4), ['-cp', '__CLASSPATH__', 'com.x.cli.Export', '--all']);
  assert.ok(java.args.includes('com.x.cli.Export'));
  assert.ok(!java.args.some((arg) => /spring\./.test(arg)), 'nothing of Spring on a plain JVM');
  assert.equal(planned.env.SPRING_PROFILES_ACTIVE, undefined);
  assert.equal(planned.env.SERVER_PORT, undefined);
  assert.match(planned.steps[0].args.join(' '), /-pl :tool -am compile dependency:build-classpath/);
  const other = spring.plan(app, { mainClass: 'com.evil.Nope' });
  assert.ok(other.steps[other.steps.length - 1].args.includes('com.x.Importer'), 'a class it does not have is not run');
});
