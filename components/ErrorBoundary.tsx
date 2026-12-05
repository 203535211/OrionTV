import React from 'react';
import { View, Text, Pressable, StyleSheet, Platform } from 'react-native';
import { router } from 'expo-router';
import Logger from '@/utils/Logger';

const logger = Logger.withTag('ErrorBoundary');

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

/**
 * 全局渲染错误兜底：子组件渲染抛错时不再白屏，显示通用提示页。
 * 原始错误堆栈只写进日志供开发者定位，不展示给用户。
 */
class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // 只记录日志，不把堆栈显示在界面上。
    logger.error('[ErrorBoundary] 捕获到渲染错误:', error, info.componentStack);
  }

  private handleRetry = () => {
    this.setState({ hasError: false });
  };

  private handleGoHome = () => {
    this.setState({ hasError: false });
    try {
      router.replace('/');
    } catch (error) {
      logger.warn('[ErrorBoundary] 回首页失败:', error);
    }
  };

  render() {
    if (this.state.hasError) {
      return (
        <View style={styles.container}>
          <Text style={styles.title}>页面出现了问题</Text>
          <Text style={styles.message}>请重试一次，或返回首页继续使用。</Text>
          <View style={styles.buttonRow}>
            <Pressable
              style={styles.button}
              onPress={this.handleRetry}
              hasTVPreferredFocus={Platform.isTV}
            >
              <Text style={styles.buttonText}>重试</Text>
            </Pressable>
            <Pressable style={styles.button} onPress={this.handleGoHome}>
              <Text style={styles.buttonText}>回首页</Text>
            </Pressable>
          </View>
        </View>
      );
    }
    return this.props.children;
  }
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  title: {
    fontSize: Platform.isTV ? 28 : 22,
    fontWeight: 'bold',
    color: '#ffffff',
    marginBottom: 12,
    textAlign: 'center',
  },
  message: {
    fontSize: Platform.isTV ? 18 : 16,
    color: '#cccccc',
    marginBottom: 32,
    textAlign: 'center',
  },
  buttonRow: {
    flexDirection: 'row',
    gap: 16,
  },
  button: {
    backgroundColor: '#007AFF',
    borderRadius: 8,
    paddingVertical: 14,
    paddingHorizontal: 32,
  },
  buttonText: {
    fontSize: Platform.isTV ? 18 : 16,
    fontWeight: 'bold',
    color: '#ffffff',
  },
});

export default ErrorBoundary;
