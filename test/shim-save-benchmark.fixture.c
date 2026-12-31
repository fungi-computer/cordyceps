#define _GNU_SOURCE
#include <sys/stat.h>
#include <sys/resource.h>
#include <fcntl.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <errno.h>
#include <string.h>

static void check(int ok,const char *what) {
  if(!ok) { fprintf(stderr,"FAIL %s: %s\n",what,strerror(errno)); exit(1); }
}
static double now(void) {
  struct timespec t; clock_gettime(CLOCK_MONOTONIC,&t);
  return t.tv_sec+t.tv_nsec/1e9;
}
typedef struct { double wall,cpu; } sample;
static sample mark(void) {
  struct rusage u; check(getrusage(RUSAGE_SELF,&u)==0,"getrusage");
  return (sample){ now(),u.ru_utime.tv_sec+u.ru_utime.tv_usec/1e6+
    u.ru_stime.tv_sec+u.ru_stime.tv_usec/1e6 };
}
static void measure(const char *name,sample start) {
  sample end=mark(); struct rusage u;
  check(getrusage(RUSAGE_SELF,&u)==0,"getrusage");
  printf("MEASURE %s_ms=%.3f cpu_ms=%.3f peak_rss_kib=%ld ",
    name,(end.wall-start.wall)*1000,(end.cpu-start.cpu)*1000,u.ru_maxrss);
}
static void writeall(int fd,char *buf,size_t len) {
  while(len) { ssize_t n=write(fd,buf,len); check(n>0,"write"); buf+=n; len-=n; }
}
static long long dirty(void) {
  FILE *f=fopen("/proc/meminfo","r"); char line[256]; long long sum=0,kb;
  while(fgets(line,sizeof(line),f))
    if(sscanf(line,"Dirty: %lld kB",&kb)==1 || sscanf(line,"Writeback: %lld kB",&kb)==1) sum+=kb;
  fclose(f); return sum*1024;
}
static void pass(int root,int perfile) {
  struct stat s; char path[128];
  if(!perfile) check(syncfs(root)==0,"pass syncfs");
  for(int d=0;d<100;d++) for(int f=0;f<1000;f++) {
    snprintf(path,sizeof(path),"/many/%d/%d",d,f);
    if(perfile) {
      int fd=open(path,O_RDONLY); check(fd>=0,"open for sync");
      check(fdatasync(fd)==0,"per-file fdatasync"); close(fd);
    }
    check(lstat(path,&s)==0,"lstat");
  }
  if(perfile) {
    int fd=open("/ten-gib",O_RDONLY); check(fd>=0,"big sync open");
    check(fdatasync(fd)==0,"big clean fdatasync"); close(fd);
  }
  check(lstat("/ten-gib",&s)==0,"big lstat");
}
int main(void) {
  setvbuf(stdout,NULL,_IONBF,0);
  char *buf=malloc(1048576); check(buf!=NULL,"malloc");
  for(int i=0;i<1048576;i++) buf[i]=(char)(i*17+13);
  int root=open("/",O_RDONLY|O_DIRECTORY); check(root>=0,"root fd");
  sample start=mark();
  check(mkdir("/many",0700)==0,"mkdir many");
  char path[128];
  for(int d=0;d<100;d++) {
    snprintf(path,sizeof(path),"/many/%d",d); check(mkdir(path,0700)==0,"mkdir dir");
    for(int f=0;f<1000;f++) {
      snprintf(path,sizeof(path),"/many/%d/%d",d,f);
      int fd=open(path,O_CREAT|O_WRONLY|O_EXCL,0600); check(fd>=0,"create small");
      writeall(fd,buf,32); close(fd);
    }
  }
  measure("create100k",start); printf("dirty_bytes=%lld\n",dirty());
  int big=open("/ten-gib",O_CREAT|O_RDWR|O_EXCL,0600); check(big>=0,"big open");
  start=mark();
  for(int i=0;i<10240;i++) writeall(big,buf,1048576);
  measure("write10GiB",start); printf("bytes=10737418240 dirty_bytes=%lld\n",dirty());
  start=mark(); check(syncfs(root)==0,"initial syncfs");
  measure("dirty_syncfs",start); printf("dirty_bytes_after=%lld\n",dirty());
  for(int i=0;i<5;i++) {
    start=mark(); check(syncfs(root)==0,"clean syncfs");
    measure("clean_syncfs",start); printf("\n");
  }
  for(int i=0;i<3;i++) {
    start=mark(); pass(root,0);
    measure("syncfs_plus_100001_stats",start); printf("content_bytes=0\n");
  }
  start=mark(); pass(root,1);
  measure("fdatasync_per_file_plus_100001_stats",start); printf("content_bytes=0\n");
  start=mark(); long long bytes=0;
  for(int d=0;d<100;d++) for(int f=0;f<1000;f++) {
    snprintf(path,sizeof(path),"/many/%d/%d",d,f);
    int fd=open(path,O_RDONLY); check(fd>=0,"content open");
    ssize_t n=read(fd,buf,1048576); check(n==32,"content read"); bytes+=n; close(fd);
  }
  check(lseek(big,0,SEEK_SET)==0,"seek big");
  ssize_t n; while((n=read(big,buf,1048576))>0) bytes+=n;
  check(n==0,"read big");
  measure("full_content_read",start); printf("content_bytes=%lld\n",bytes);
  printf("BENCHMARK_PASS\n");
  close(big); close(root); free(buf);
  return 0;
}
