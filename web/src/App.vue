<template>
  <!-- 顶部导航：三个入口，控制页会隐藏以免误触 -->
  <header class="nav">
    <div class="nav-inner">
      <router-link to="/" class="brand">
        <span class="dot"></span>
        RemoteDesk
      </router-link>
      <nav class="links">
        <router-link to="/" exact-active-class="active">远程控制</router-link>
        <router-link to="/host" active-class="active">本机被控</router-link>
        <router-link to="/wall" active-class="active">屏幕墙</router-link>
        <router-link to="/admin" active-class="active">管理后台</router-link>
      </nav>
    </div>
  </header>
  <router-view />
</template>

<script setup lang="ts">
// 无逻辑，仅承载导航与路由出口
</script>

<style scoped>
.nav {
  border-bottom: 1px solid var(--border);
  background: rgba(14, 17, 22, 0.85);
  backdrop-filter: blur(12px);
  position: sticky;
  top: 0;
  z-index: 50;
}

.nav-inner {
  max-width: 1180px;
  margin: 0 auto;
  padding: 0 20px;
  height: 56px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.brand {
  font-weight: 650;
  font-size: 15px;
  display: flex;
  align-items: center;
  gap: 8px;
}

.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--success);
  box-shadow: 0 0 10px var(--success);
}

.links {
  display: flex;
  gap: 4px;
}

.links a {
  padding: 7px 13px;
  border-radius: 8px;
  color: var(--text-dim);
  font-size: 13px;
  transition: all 0.15s;
}

.links a:hover {
  color: var(--text);
  background: var(--bg-soft);
}

.links a.active {
  color: var(--text);
  background: var(--bg-soft);
}
</style>